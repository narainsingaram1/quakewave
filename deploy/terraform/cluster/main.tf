# The expensive part. Create it for benchmarks and live demos, then destroy it.
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    helm   = { source = "hashicorp/helm", version = "~> 3.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  backend "s3" {
    key          = "cluster.tfstate"
    region       = "us-west-2"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = var.region
  default_tags { tags = { project = "quakewave", stack = "cluster" } }
}

provider "helm" {
  kubernetes = {
    host                   = module.eks.cluster_endpoint
    cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)
    exec = {
      api_version = "client.authentication.k8s.io/v1beta1"
      command     = "aws"
      args        = ["eks", "get-token", "--cluster-name", module.eks.cluster_name, "--region", var.region]
    }
  }
}

data "aws_availability_zones" "up" {
  state = "available"
  filter {
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}
data "aws_caller_identity" "me" {}

locals {
  name  = "quakewave"
  zones = slice(data.aws_availability_zones.up.names, 0, 3)
}

module "network" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 6.0"

  name                 = local.name
  cidr                 = "10.40.0.0/16"
  azs                  = local.zones
  public_subnets       = ["10.40.0.0/22", "10.40.4.0/22", "10.40.8.0/22"]
  private_subnets      = ["10.40.32.0/20", "10.40.48.0/20", "10.40.64.0/20"]
  database_subnets     = ["10.40.100.0/24", "10.40.101.0/24", "10.40.102.0/24"]
  enable_nat_gateway   = true
  single_nat_gateway   = true # one is enough for a cluster that lives for hours
  enable_dns_hostnames = true
  public_subnet_tags   = { "kubernetes.io/role/elb" = 1 }
  private_subnet_tags  = { "kubernetes.io/role/internal-elb" = 1 }
}

# Reading the waveform archive stays inside AWS and costs nothing.
resource "aws_vpc_endpoint" "s3" {
  vpc_id          = module.network.vpc_id
  service_name    = "com.amazonaws.${var.region}.s3"
  route_table_ids = module.network.private_route_table_ids
}

module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 21.0"

  name                                     = local.name
  kubernetes_version                       = var.kubernetes_version
  vpc_id                                   = module.network.vpc_id
  subnet_ids                               = module.network.private_subnets
  endpoint_public_access                   = true
  endpoint_public_access_cidrs             = var.admin_cidrs
  enable_cluster_creator_admin_permissions = true
  # An outdated version costs six times as much. Upgrade instead of paying.
  upgrade_policy = { support_type = "STANDARD" }

  access_entries = {
    github = {
      principal_arn = var.deploy_role_arn
      policy_associations = {
        edit = {
          policy_arn   = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSAdminPolicy"
          access_scope = { type = "namespace", namespaces = ["quakewave"] }
        }
      }
    }
  }

  addons = {
    vpc-cni = {
      before_compute       = true
      configuration_values = jsonencode({ enableNetworkPolicy = "true" })
    }
    eks-pod-identity-agent = { before_compute = true }
    coredns                = {}
    kube-proxy             = {}
    aws-ebs-csi-driver = {
      pod_identity_association = [{ role_arn = aws_iam_role.pod["ebs"].arn, service_account = "ebs-csi-controller-sa" }]
    }
  }

  eks_managed_node_groups = {
    main = {
      ami_type       = "AL2023_ARM_64_STANDARD"
      instance_types = var.instance_types
      min_size       = 3
      max_size       = 6
      desired_size   = 3 # one per zone, so each broker has its own
      block_device_mappings = {
        root = { device_name = "/dev/xvda", ebs = { volume_size = 50, volume_type = "gp3", encrypted = true, delete_on_termination = true } }
      }
    }
  }
}

# --- pod permissions ---------------------------------------------------------------
resource "aws_iam_role" "pod" {
  for_each = toset(["ebs", "secrets", "alb"])
  name     = "${local.name}-pod-${each.key}"
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Principal = { Service = "pods.eks.amazonaws.com" }, Action = ["sts:AssumeRole", "sts:TagSession"]
  }] })
}

resource "aws_iam_role_policy_attachment" "ebs" {
  role       = aws_iam_role.pod["ebs"].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonEBSCSIDriverPolicy"
}

resource "aws_iam_role_policy" "secrets" {
  role = aws_iam_role.pod["secrets"].id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"], Resource = aws_secretsmanager_secret.app.arn
  }] })
}

resource "aws_iam_role_policy" "alb" {
  role   = aws_iam_role.pod["alb"].id
  policy = file("${path.module}/alb-controller-policy.json")
}

resource "aws_eks_pod_identity_association" "pod" {
  for_each        = { secrets = ["external-secrets", "external-secrets"], alb = ["kube-system", "aws-load-balancer-controller"] }
  cluster_name    = module.eks.cluster_name
  namespace       = each.value[0]
  service_account = each.value[1]
  role_arn        = aws_iam_role.pod[each.key].arn
}

# --- database -------------------------------------------------------------------------
resource "aws_security_group" "database" {
  name_prefix = "${local.name}-db-"
  vpc_id      = module.network.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "database" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = module.eks.node_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

resource "random_password" "generated" {
  for_each = toset(["database", "session", "internal"])
  length   = 48
  special  = false
}

resource "aws_db_parameter_group" "tls" {
  name_prefix = "${local.name}-"
  family      = "postgres17"
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
}

resource "aws_db_instance" "main" {
  identifier_prefix       = "${local.name}-"
  engine                  = "postgres"
  engine_version          = "17"
  instance_class          = "db.t4g.small"
  allocated_storage       = 20
  storage_type            = "gp3"
  storage_encrypted       = true
  db_name                 = "quakewave"
  username                = "quakewave"
  password                = random_password.generated["database"].result
  db_subnet_group_name    = module.network.database_subnet_group_name
  vpc_security_group_ids  = [aws_security_group.database.id]
  parameter_group_name    = aws_db_parameter_group.tls.name
  publicly_accessible     = false
  multi_az                = var.keep_data
  backup_retention_period = 7
  # Demos leave nothing behind. Set keep_data for anything worth keeping.
  deletion_protection       = var.keep_data
  skip_final_snapshot       = !var.keep_data
  final_snapshot_identifier = var.keep_data ? "${local.name}-final" : null
  delete_automated_backups  = !var.keep_data
}

# --- secrets -----------------------------------------------------------------------------
resource "aws_secretsmanager_secret" "app" {
  name                    = "quakewave/app"
  recovery_window_in_days = 0 # so the stack can be recreated right away
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id
  secret_string = jsonencode({
    database-url        = "postgres://quakewave:${random_password.generated["database"].result}@${aws_db_instance.main.endpoint}/quakewave?sslmode=require"
    postgres-password   = random_password.generated["database"].result
    admin-password-hash = var.admin_password_hash
    session-key         = random_password.generated["session"].result
    internal-token      = random_password.generated["internal"].result
  })
}

# --- cluster software ----------------------------------------------------------------------
locals {
  charts = {
    cert-manager = {
      repo = "https://charts.jetstack.io", namespace = "cert-manager", version = "v1.19.1"
      set  = { "crds.enabled" = "true" }
    }
    external-secrets = {
      repo = "https://charts.external-secrets.io", namespace = "external-secrets", version = "1.1.0"
      set  = {}
    }
    keda = {
      repo = "https://kedacore.github.io/charts", namespace = "keda", version = "2.18.1"
      set  = {}
    }
    aws-load-balancer-controller = {
      repo = "https://aws.github.io/eks-charts", namespace = "kube-system", version = "1.16.0"
      set  = { "clusterName" = local.name, "vpcId" = module.network.vpc_id, "region" = var.region, "serviceAccount.name" = "aws-load-balancer-controller" }
    }
    kube-prometheus-stack = {
      repo = "https://prometheus-community.github.io/helm-charts", namespace = "monitoring", version = "80.0.0"
      set  = { "prometheus.prometheusSpec.podMonitorSelectorNilUsesHelmValues" = "false", "alertmanager.enabled" = "true" }
    }
  }
}

resource "helm_release" "addon" {
  for_each         = local.charts
  name             = each.key
  repository       = each.value.repo
  chart            = each.key
  version          = each.value.version
  namespace        = each.value.namespace
  create_namespace = true
  timeout          = 600
  set              = [for k, v in each.value.set : { name = k, value = v }]
  depends_on       = [module.eks, aws_eks_pod_identity_association.pod]
}

# Storage class and secret store, as a tiny chart so no extra provider is needed.
resource "helm_release" "glue" {
  name       = "quakewave-glue"
  chart      = "${path.module}/glue"
  namespace  = "kube-system"
  set        = [{ name = "region", value = var.region }]
  depends_on = [helm_release.addon]
}
