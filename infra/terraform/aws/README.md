# AegisOps on AWS (Terraform)

Secondary-cloud footprint proving the platform is portable: the same Helm
chart (`deploy/helm/aegisops/`) runs on EKS here and on AKS in
[`../azure/`](../azure/). Azure remains primary — see
[`docs/adr/0002-multi-cloud-azure-primary.md`](../../../docs/adr/0002-multi-cloud-azure-primary.md).

Deliberately **self-contained**: no external Terraform modules, so every
resource is visible and `terraform validate` needs no network access.

## What it creates

| Resource | Notes |
|---|---|
| VPC `10.20.0.0/16`, 2 AZs | Public subnets (NAT, ALBs) + private subnets (nodes, internal LBs), tagged for AWS Load Balancer Controller discovery |
| NAT gateway(s) | 1 shared by default (cheap, single-AZ egress dependency); `single_nat_gateway=false` for one per AZ |
| EKS cluster | Private+public API endpoint, all control-plane log types to CloudWatch, KMS envelope encryption of secrets |
| Managed node group `apps` | Private subnets only, `t3.large` default, min 2 / max 5, `max_unavailable=1` on updates |
| ECR `aegisops-api` | Immutable tags, scan-on-push, lifecycle policy keeping last 20 images |
| IAM roles | Cluster role + node role with only the three managed policies a node group needs; workloads use IRSA, never the node role |
| CloudWatch log group | EKS control-plane logs, 30-day retention default |

No credentials are hardcoded — authenticate with AWS SSO locally or GitHub
OIDC federation in CI.

## Usage

```bash
cd infra/terraform/aws
terraform init
terraform plan  -var environment=dev
terraform apply -var environment=dev

$(terraform output -raw update_kubeconfig_command)
aws ecr get-login-password --region ap-south-1 \
  | docker login --username AWS --password-stdin $(terraform output -raw ecr_repository_url | cut -d/ -f1)
docker build -t $(terraform output -raw ecr_repository_url):1.0.0 ../../../backend
docker push     $(terraform output -raw ecr_repository_url):1.0.0
```

Then deploy the Helm chart with the ECR image repository, or point ArgoCD
at this cluster.

## Production hardening checklist (not in dev defaults)

- Restrict `endpoint_public_access` CIDRs or disable the public endpoint.
- `single_nat_gateway = false`; consider VPC endpoints for ECR/S3/STS to
  cut NAT data-processing charges.
- Register the cluster OIDC issuer in IAM and use IRSA per workload.
- Enable EKS add-ons management (VPC CNI, CoreDNS, kube-proxy, EBS CSI)
  and the AWS Load Balancer Controller for ALB ingress.
- Remote state in S3 + DynamoDB locking (commented backend block in
  [`main.tf`](main.tf)).

## Cost notes (rough, dev defaults)

EKS control plane is a flat hourly charge; nodes and the NAT gateway
(hourly + per-GB) dominate after that. `terraform destroy` when idle —
ECR images in a `dev` repo are force-deleted with it.
