# Deploying to AWS

Not yet run against a real account. The Terraform validates and the chart is tested on kind; expect small fixes the first time.

**Cost.** About $0.60 an hour while the cluster exists: EKS $0.10, three `m7g.large` about $0.25, NAT and load balancer about $0.07, RDS about $0.03, and disks. An outdated Kubernetes version raises the EKS fee to $0.60. The public site costs cents a month.

## Once

```bash
aws s3api create-bucket --bucket <state-bucket> --region us-west-2 --create-bucket-configuration LocationConstraint=us-west-2
```
```bash
cd deploy/terraform/base && terraform init -backend-config=bucket=<state-bucket> && terraform apply -var alert_email=<you> -var github_repository=<owner/name>
```

This creates the billing alarm first, then the image registry, the public site and the role GitHub Actions uses. Copy the outputs into GitHub repository variables: `AWS_DEPLOY_ROLE`, `REGISTRY`, `SITE_BUCKET`, `SITE_DISTRIBUTION`, plus `HOST` and `CERTIFICATE_ARN` for your domain.

## For a benchmark or demo

```bash
cd deploy/terraform/cluster && terraform init -backend-config=bucket=<state-bucket> && terraform apply
```

It asks for your IP range, the deploy role and a bcrypt hash of the admin password (`htpasswd -nB admin`). Then run the *Release* workflow by hand. It builds and signs the images, deploys, replays an earthquake, and rolls back if no alert arrives.

## Afterwards

```bash
helm uninstall quakewave -n quakewave && kubectl delete pvc --all -n quakewave
```
```bash
cd deploy/terraform/cluster && terraform destroy
```

Remove the chart first: the load balancer and the disks belong to Kubernetes, not to Terraform, and would otherwise be left behind. Check with `aws resourcegroupstaggingapi get-resources --tag-filters Key=project,Values=quakewave`.

## Restoring the database

RDS keeps 7 days of backups. On kind and other self-hosted clusters a nightly job writes `pg_dump` files. Rehearse a restore with `deploy/restore-drill.sh`.
