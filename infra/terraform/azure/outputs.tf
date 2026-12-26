output "resource_group_name" {
  description = "Resource group holding the AegisOps Azure footprint."
  value       = azurerm_resource_group.main.name
}

output "aks_cluster_name" {
  description = "AKS cluster name (az aks get-credentials --name <this>)."
  value       = azurerm_kubernetes_cluster.main.name
}

output "aks_oidc_issuer_url" {
  description = "OIDC issuer URL — needed when creating federated credentials for workload identity."
  value       = azurerm_kubernetes_cluster.main.oidc_issuer_url
}

output "acr_login_server" {
  description = "ACR login server; tag images as <this>/aegisops-api:<version>."
  value       = azurerm_container_registry.main.login_server
}

output "key_vault_name" {
  description = "Key Vault name for workload secrets."
  value       = azurerm_key_vault.main.name
}

output "key_vault_uri" {
  description = "Key Vault URI."
  value       = azurerm_key_vault.main.vault_uri
}

output "log_analytics_workspace_id" {
  description = "Log Analytics workspace receiving Container Insights data."
  value       = azurerm_log_analytics_workspace.main.id
}

output "apim_gateway_url" {
  description = "API Management gateway URL (front door for the AegisOps API)."
  value       = azurerm_api_management.main.gateway_url
}

output "get_credentials_command" {
  description = "Copy-paste command to fetch kubeconfig (Entra ID auth)."
  value       = "az aks get-credentials --resource-group ${azurerm_resource_group.main.name} --name ${azurerm_kubernetes_cluster.main.name}"
}
