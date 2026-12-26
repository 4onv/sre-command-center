output "cluster_name" {
  description = "EKS cluster name."
  value       = aws_eks_cluster.main.name
}

output "cluster_endpoint" {
  description = "EKS API server endpoint."
  value       = aws_eks_cluster.main.endpoint
}

output "cluster_oidc_issuer_url" {
  description = "OIDC issuer URL — register it as an IAM identity provider for IRSA (pod-level AWS permissions)."
  value       = aws_eks_cluster.main.identity[0].oidc[0].issuer
}

output "vpc_id" {
  description = "VPC ID."
  value       = aws_vpc.main.id
}

output "private_subnet_ids" {
  description = "Private subnet IDs (EKS nodes, internal load balancers)."
  value       = aws_subnet.private[*].id
}

output "public_subnet_ids" {
  description = "Public subnet IDs (NAT gateways, internet-facing load balancers)."
  value       = aws_subnet.public[*].id
}

output "ecr_repository_url" {
  description = "ECR repository URL; tag images as <this>:<version> (tags are immutable)."
  value       = aws_ecr_repository.api.repository_url
}

output "update_kubeconfig_command" {
  description = "Copy-paste command to configure kubectl for this cluster."
  value       = "aws eks update-kubeconfig --region ${var.region} --name ${aws_eks_cluster.main.name}"
}
