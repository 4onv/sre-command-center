variable "location" {
  description = "Azure region for all resources. Central India keeps latency low for the Bengaluru-based team; use eastus/westeurope for wider SKU availability."
  type        = string
  default     = "centralindia"
}

variable "environment" {
  description = "Deployment environment; drives naming and tags."
  type        = string
  default     = "dev"

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be one of: dev, staging, prod."
  }
}

variable "name_prefix" {
  description = "Short prefix for resource names (lowercase alphanumeric, used inside ACR/Key Vault names which forbid most punctuation)."
  type        = string
  default     = "aegisops"

  validation {
    condition     = can(regex("^[a-z0-9]{3,12}$", var.name_prefix))
    error_message = "name_prefix must be 3-12 lowercase alphanumeric characters."
  }
}

variable "kubernetes_version" {
  description = "AKS Kubernetes version. Pin minor versions deliberately and upgrade one minor at a time."
  type        = string
  default     = "1.30"
}

variable "system_node_count" {
  description = "Nodes in the system pool (runs kube-system / platform add-ons only)."
  type        = number
  default     = 2

  validation {
    condition     = var.system_node_count >= 1 && var.system_node_count <= 10
    error_message = "system_node_count must be between 1 and 10."
  }
}

variable "user_node_min_count" {
  description = "Minimum nodes in the autoscaling user (workload) pool."
  type        = number
  default     = 2
}

variable "user_node_max_count" {
  description = "Maximum nodes in the autoscaling user (workload) pool."
  type        = number
  default     = 6

  validation {
    condition     = var.user_node_max_count >= var.user_node_min_count
    error_message = "user_node_max_count must be >= user_node_min_count."
  }
}

variable "node_vm_size" {
  description = "VM size for AKS nodes. Standard_D4s_v5 is a sane general-purpose default; drop to D2s_v5 for a cheaper dev cluster."
  type        = string
  default     = "Standard_D4s_v5"
}

variable "acr_sku" {
  description = "Container Registry SKU. Premium is required for private endpoints / geo-replication."
  type        = string
  default     = "Standard"

  validation {
    condition     = contains(["Basic", "Standard", "Premium"], var.acr_sku)
    error_message = "acr_sku must be Basic, Standard, or Premium."
  }
}

variable "apim_publisher_email" {
  description = "Publisher email for API Management (required by Azure; receives service notifications)."
  type        = string
  default     = "platform@example.com"
}

variable "log_retention_days" {
  description = "Log Analytics retention. 30 days is the included minimum on the per-GB tier."
  type        = number
  default     = 30

  validation {
    condition     = var.log_retention_days >= 30 && var.log_retention_days <= 730
    error_message = "log_retention_days must be between 30 and 730."
  }
}

variable "tags" {
  description = "Extra tags merged onto every resource."
  type        = map(string)
  default     = {}
}
