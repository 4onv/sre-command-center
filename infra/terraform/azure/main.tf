# AegisOps on Azure — primary cloud (see docs/adr/0002-multi-cloud-azure-primary.md)
#
# Provisions: resource group, ACR, Log Analytics, Key Vault, AKS
# (system + user node pools, Azure CNI, workload identity, Container
# Insights monitoring), API Management, and the AcrPull role assignment
# that lets AKS pull images without registry passwords.
#
# No secrets are hardcoded: authentication is via `az login` / OIDC in CI,
# and workload secrets live in Key Vault, reached through workload identity.

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }

  # Remote state: uncomment and point at a pre-created storage account.
  # Never commit state files (see .gitignore).
  # backend "azurerm" {
  #   resource_group_name  = "rg-tfstate"
  #   storage_account_name = "staegisopstfstate"
  #   container_name       = "tfstate"
  #   key                  = "aegisops-azure.tfstate"
  # }
}

provider "azurerm" {
  features {
    key_vault {
      purge_soft_delete_on_destroy = false # keep the safety net
    }
  }
}

data "azurerm_client_config" "current" {}

locals {
  rg_name   = "rg-${var.name_prefix}-${var.environment}"
  aks_name  = "aks-${var.name_prefix}-${var.environment}"
  acr_name  = "acr${var.name_prefix}${var.environment}" # alphanumeric only
  kv_name   = "kv-${var.name_prefix}-${var.environment}"
  apim_name = "apim-${var.name_prefix}-${var.environment}"
  law_name  = "law-${var.name_prefix}-${var.environment}"

  common_tags = merge(
    {
      project     = "aegisops"
      environment = var.environment
      owner       = "platform"
      managed_by  = "terraform"
      repository  = "sre-command-center"
    },
    var.tags,
  )
}

resource "azurerm_resource_group" "main" {
  name     = local.rg_name
  location = var.location
  tags     = local.common_tags
}

# --- Observability -----------------------------------------------------------
resource "azurerm_log_analytics_workspace" "main" {
  name                = local.law_name
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "PerGB2018"
  retention_in_days   = var.log_retention_days
  tags                = local.common_tags
}

# --- Container registry ------------------------------------------------------
resource "azurerm_container_registry" "main" {
  name                = local.acr_name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  sku                 = var.acr_sku
  admin_enabled       = false # pulls authenticate via managed identity (AcrPull)
  tags                = local.common_tags
}

# --- Key Vault ---------------------------------------------------------------
resource "azurerm_key_vault" "main" {
  name                       = local.kv_name
  location                   = azurerm_resource_group.main.location
  resource_group_name        = azurerm_resource_group.main.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  soft_delete_retention_days = 7
  purge_protection_enabled   = var.environment == "prod"
  rbac_authorization_enabled = true # Azure RBAC, not legacy access policies
  tags                       = local.common_tags
}

# The identity running Terraform can manage secrets; workloads get read-only
# access through their own federated identities (see Helm serviceaccount).
resource "azurerm_role_assignment" "kv_secrets_officer" {
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

# --- AKS ---------------------------------------------------------------------
resource "azurerm_kubernetes_cluster" "main" {
  name                = local.aks_name
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  dns_prefix          = local.aks_name
  kubernetes_version  = var.kubernetes_version

  # Workload identity + OIDC issuer: pods exchange a projected SA token for
  # an Entra ID token — no stored cloud credentials in the cluster.
  oidc_issuer_enabled       = true
  workload_identity_enabled = true

  # Local accounts disabled: access is Entra ID + Azure RBAC only.
  local_account_disabled            = true
  role_based_access_control_enabled = true

  azure_active_directory_role_based_access_control {
    azure_rbac_enabled = true
  }

  identity {
    type = "SystemAssigned"
  }

  # System pool: platform add-ons only (CriticalAddonsOnly taint applied by
  # only_critical_addons_enabled), so user workloads cannot starve kube-system.
  default_node_pool {
    name                         = "system"
    vm_size                      = var.node_vm_size
    node_count                   = var.system_node_count
    zones                        = ["1", "2", "3"]
    only_critical_addons_enabled = true
    os_disk_size_gb              = 64
    upgrade_settings {
      max_surge = "33%"
    }
  }

  network_profile {
    network_plugin    = "azure" # Azure CNI: pods get VNet IPs, NetworkPolicy enforced
    network_policy    = "azure"
    load_balancer_sku = "standard"
    service_cidr      = "10.2.0.0/16"
    dns_service_ip    = "10.2.0.10"
  }

  # Container Insights -> Log Analytics (metrics + logs for the Grafana
  # dashboard in observability/).
  oms_agent {
    log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id
  }

  # Secrets Store CSI driver: mount Key Vault secrets as files, auto-rotate.
  key_vault_secrets_provider {
    secret_rotation_enabled  = true
    secret_rotation_interval = "2m"
  }

  auto_scaler_profile {
    balance_similar_node_groups = true
    expander                    = "least-waste"
  }

  tags = local.common_tags
}

# User pool: runs the AegisOps workloads, cluster-autoscaled.
resource "azurerm_kubernetes_cluster_node_pool" "user" {
  name                  = "user"
  kubernetes_cluster_id = azurerm_kubernetes_cluster.main.id
  vm_size               = var.node_vm_size
  zones                 = ["1", "2", "3"]
  auto_scaling_enabled  = true
  min_count             = var.user_node_min_count
  max_count             = var.user_node_max_count
  os_disk_size_gb       = 64
  node_labels = {
    "workload-type" = "apps"
  }
  upgrade_settings {
    max_surge = "33%"
  }
  tags = local.common_tags
}

# AKS kubelet identity may pull from ACR — no imagePullSecrets, no passwords.
resource "azurerm_role_assignment" "acr_pull" {
  scope                = azurerm_container_registry.main.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_kubernetes_cluster.main.kubelet_identity[0].object_id
}

# --- API Management ----------------------------------------------------------
# Developer SKU: cheap, single unit, NO SLA — fine for dev/demo and for
# learning APIM policies; use StandardV2/Premium (zone-redundant) in prod.
resource "azurerm_api_management" "main" {
  name                = local.apim_name
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  publisher_name      = "AegisOps Platform"
  publisher_email     = var.apim_publisher_email
  sku_name            = "Developer_1"

  identity {
    type = "SystemAssigned"
  }

  tags = local.common_tags
}
