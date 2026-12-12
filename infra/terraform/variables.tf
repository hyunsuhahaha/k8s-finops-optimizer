variable "kubeconfig" {
  type    = string
  default = "~/.kube/config"
}
variable "kube_context" {
  type    = string
  default = "k3d-finops"
}
variable "gitops_repo_url" {
  type    = string
  default = "https://github.com/hyunsuhahaha/k8s-finops-optimizer.git"
}
variable "gitops_repo_token" {
  description = "Read-only token for Argo CD to pull the private GitOps repo. Pass via TF_VAR_gitops_repo_token; never commit."
  type        = string
  sensitive   = true
}
variable "argocd_chart_version" {
  type    = string
  default = "10.20.9"
}
variable "argocd_apps_chart_version" {
  type    = string
  default = "2.0.10"
}
variable "optimizer_github_token" {
  description = "Token the optimizer uses to open PRs (scope it to the GitOps repo: contents + pull requests). Pass via TF_VAR_optimizer_github_token."
  type        = string
  sensitive   = true
}
