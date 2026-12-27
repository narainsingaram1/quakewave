# Cheap things that stay: billing alarm, image registry, public site and the
# GitHub sign-in. Apply this once, before the cluster exists.
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  backend "s3" {
    key          = "base.tfstate"
    region       = "us-west-2"
    encrypt      = true
    use_lockfile = true
    # bucket comes from: terraform init -backend-config=bucket=<state bucket>
  }
}

provider "aws" {
  region = var.region
  default_tags { tags = { project = "quakewave", stack = "base" } }
}

variable "region" {
  type    = string
  default = "us-west-2" # next to the SCEDC waveform archive
}
variable "alert_email" {
  type        = string
  description = "Where billing alarms go."
}
variable "monthly_budget_usd" {
  type    = number
  default = 60
}
variable "github_repository" {
  type        = string
  description = "owner/name of the GitHub repository allowed to deploy."
}

data "aws_caller_identity" "me" {}
data "aws_partition" "current" {}

# --- billing alarm, first -----------------------------------------------------
resource "aws_budgets_budget" "monthly" {
  name         = "quakewave-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  dynamic "notification" {
    for_each = { half = [50, "ACTUAL"], most = [80, "ACTUAL"], over = [100, "FORECASTED"] }
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value[0]
      threshold_type             = "PERCENTAGE"
      notification_type          = notification.value[1]
      subscriber_email_addresses = [var.alert_email]
    }
  }
}

# --- images ---------------------------------------------------------------------
resource "aws_ecr_repository" "service" {
  for_each             = toset(["ingest", "windower", "associator", "gateway", "scorer"])
  name                 = "quakewave/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
  encryption_configuration { encryption_type = "AES256" }
}

resource "aws_ecr_lifecycle_policy" "keep_recent" {
  for_each   = aws_ecr_repository.service
  repository = each.value.name
  policy = jsonencode({ rules = [{
    rulePriority = 1, description = "Keep the last 20 images"
    selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 20 }
    action       = { type = "expire" }
  }] })
}

# --- public site: recorded runs on plain storage -----------------------------------
resource "aws_s3_bucket" "site" {
  bucket_prefix = "quakewave-site-"
}

resource "aws_s3_bucket_public_access_block" "site" {
  bucket                  = aws_s3_bucket.site.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_cloudfront_origin_access_control" "site" {
  name                              = "quakewave-site"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# /results is stored as results.html
resource "aws_cloudfront_function" "pages" {
  name    = "quakewave-pages"
  runtime = "cloudfront-js-2.0"
  code    = <<-JS
    function handler(event) {
      var r = event.request;
      if (r.uri !== "/" && !r.uri.includes(".")) r.uri = r.uri.replace(/\/$/, "") + ".html";
      return r;
    }
  JS
}

resource "aws_cloudfront_response_headers_policy" "site" {
  name = "quakewave-site"
  security_headers_config {
    content_type_options { override = true }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "same-origin"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      override                   = true
    }
  }
}

data "aws_cloudfront_cache_policy" "optimized" { name = "Managed-CachingOptimized" }

resource "aws_cloudfront_distribution" "site" {
  enabled             = true
  default_root_object = "index.html"
  price_class         = "PriceClass_100"
  http_version        = "http2and3"
  origin {
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_id                = "site"
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }
  default_cache_behavior {
    target_origin_id           = "site"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.pages.arn
    }
  }
  custom_error_response {
    error_code         = 403
    response_code      = 404
    response_page_path = "/404.html"
  }
  restrictions {
    geo_restriction { restriction_type = "none" }
  }
  viewer_certificate { cloudfront_default_certificate = true }
}

resource "aws_s3_bucket_policy" "site" {
  bucket = aws_s3_bucket.site.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect    = "Allow", Principal = { Service = "cloudfront.amazonaws.com" }
    Action    = "s3:GetObject", Resource = "${aws_s3_bucket.site.arn}/*"
    Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.site.arn } }
  }] })
}

# --- GitHub Actions signs in with short-lived credentials ----------------------------
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "deploy" {
  name                 = "quakewave-github-deploy"
  max_session_duration = 3600
  assume_role_policy = jsonencode({ Version = "2012-10-17", Statement = [{
    Effect    = "Allow", Action = "sts:AssumeRoleWithWebIdentity"
    Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
    Condition = { StringEquals = {
      "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
      # Only jobs in a protected GitHub environment, never pull requests.
      "token.actions.githubusercontent.com:sub" = [
        "repo:${var.github_repository}:environment:staging",
        "repo:${var.github_repository}:environment:production",
      ]
    } }
  }] })
}

resource "aws_iam_role_policy" "deploy" {
  role = aws_iam_role.deploy.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
    { Effect = "Allow", Resource = [for r in aws_ecr_repository.service : r.arn]
    Action = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:DescribeImageScanFindings"] },
    { Effect = "Allow", Action = ["s3:PutObject", "s3:DeleteObject"], Resource = "${aws_s3_bucket.site.arn}/*" },
    { Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.site.arn },
    { Effect = "Allow", Action = "cloudfront:CreateInvalidation", Resource = aws_cloudfront_distribution.site.arn },
    { Effect = "Allow", Action = "eks:DescribeCluster", Resource = "arn:${data.aws_partition.current.partition}:eks:${var.region}:${data.aws_caller_identity.me.account_id}:cluster/quakewave*" },
  ] })
}

output "registry" { value = "${data.aws_caller_identity.me.account_id}.dkr.ecr.${var.region}.amazonaws.com/quakewave" }
output "site_bucket" { value = aws_s3_bucket.site.id }
output "site_url" { value = "https://${aws_cloudfront_distribution.site.domain_name}" }
output "site_distribution" { value = aws_cloudfront_distribution.site.id }
output "deploy_role" { value = aws_iam_role.deploy.arn }
