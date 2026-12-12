output "argocd_port_forward" {
  value = "kubectl -n argocd port-forward svc/argocd-server 8081:80"
}
