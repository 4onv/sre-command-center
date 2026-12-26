# AegisOps on Azure (Terraform)

Primary-cloud footprint for AegisOps (see
[`docs/adr/0002-multi-cloud-azure-primary.md`](../../../docs/adr/0002-multi-cloud-azure-primary.md)).
The same workload is described for AWS in [`../aws/`](../aws/) and for
Azure-native deployments in [`../../bicep/`](../../bicep/).

## What it creates

| Resource | Notes |
|---|---|
| Resource group `rg-aegisops-<env>` | Everything lives here; one `terraform destroy` cleans up |
| ACR `acraegisops<env>` | Admin user **disabled**; AKS pulls via managed identity (`AcrPull`) |
| Log Analytics `law-aegisops-<env>` | Container Insights sink, 30-day retention default |
| Key Vault `kv-aegisops-<env>` | RBAC authorization, soft delete, purge protection in prod |
| AKS `aks-aegisops-<env>` | System pool (critical add-ons only) + autoscaling user pool, 3 AZs, Azure CNI + Azure NetworkPolicy, workload identity + OIDC issuer, local accounts disabled (Entra ID RBAC), Secrets Store CSI with rotation |
| API Management `apim-aegisops-<env>` | **Developer SKU — no SLA**, for dev/demo; use StandardV2/Premium in prod |

No secrets are hardcoded anywhere. Authenticate with `az login` locally or
OIDC federation in CI; workload secrets belong in Key Vault and are mounted
via the Secrets Store CSI driver.

## Usage

```bash
cd infra/terraform/azure
terraform init
terraform plan  -var environment=dev
terraform apply -var environment=dev

# Connect kubectl (Entra ID sign-in) and push the API image:
$(terraform output -raw get_credentials_command)
az acr login --name $(terraform output -raw acr_login_server | cut -d. -f1)
docker build -t $(terraform output -raw acr_login_server)/aegisops-api:1.0.0 ../../../backend
docker push     $(terraform output -raw acr_login_server)/aegisops-api:1.0.0
```

Then deploy with Helm (`deploy/helm/aegisops/`) or let ArgoCD sync it
(`deploy/argocd/application.yaml`).

## Variables

See [`variables.tf`](variables.tf) — every variable has a default, and the
risky ones (environment, name prefix, node counts, SKUs, retention) carry
validation blocks. Common overrides:

```bash
terraform apply \
  -var environment=staging \
  -var location=eastus \
  -var node_vm_size=Standard_D2s_v5 \
  -var apim_publisher_email=you@example.com
```

## State

Local state by default (fine for a lab). For shared use, uncomment the
`backend "azurerm"` block in [`main.tf`](main.tf) and point it at a
pre-created storage account. State files are git-ignored and must never be
committed — they contain resource IDs and, potentially, sensitive values.

## Cost notes (rough, dev defaults)

AKS nodes dominate: 4 × `Standard_D4s_v5` ≈ the bulk of the bill; APIM
Developer and ACR Standard are comparatively small. Scale node pools to the
minimums or `terraform destroy` when not in use. Prices vary by region —
check the Azure pricing calculator before leaving it running.
