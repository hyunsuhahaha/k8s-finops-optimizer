# Stage 1: namespaces + Argo CD (installs the Application CRD).
resource "kubernetes_namespace_v1" "platform" {
  for_each = toset(["argocd", "finops-system"])
  metadata { name = each.key }
}

resource "helm_release" "argocd" {
  name       = "argocd"
  namespace  = kubernetes_namespace_v1.platform["argocd"].metadata[0].name
  repository = "https://argoproj.github.io/argo-helm"
  chart      = "argo-cd"
  version    = var.argocd_chart_version
  wait       = true
  values = [yamlencode({
    dex           = { enabled = false }
    notifications = { enabled = false }
    configs = {
      params = { "server.insecure" = true }
      cm     = { "timeout.reconciliation" = "60s" }
    }
  })]
}

resource "kubernetes_secret_v1" "gitops_repo" {
  metadata {
    name      = "gitops-repo"
    namespace = kubernetes_namespace_v1.platform["argocd"].metadata[0].name
    labels    = { "argocd.argoproj.io/secret-type" = "repository" }
  }
  data = {
    type     = "git"
    url      = var.gitops_repo_url
    username = "git"
    password = var.gitops_repo_token
  }
}

# Stage 2: root app-of-apps. Uses the argocd-apps chart instead of kubernetes_manifest so the plan
# does not need the Application CRD to exist before stage 1 is applied.
resource "helm_release" "root_app" {
  depends_on = [helm_release.argocd, kubernetes_secret_v1.gitops_repo]
  name       = "root-app"
  namespace  = "argocd"
  repository = "https://argoproj.github.io/argo-helm"
  chart      = "argocd-apps"
  version    = var.argocd_apps_chart_version
  values = [yamlencode({
    applications = {
      root = {
        namespace   = "argocd"
        project     = "default"
        source      = { repoURL = var.gitops_repo_url, targetRevision = "main", path = "deploy/apps" }
        destination = { server = "https://kubernetes.default.svc", namespace = "argocd" }
        syncPolicy  = { automated = { prune = true, selfHeal = true } }
      }
    }
  })]
}

# Access control for the optimizer: its GitHub credential lives only in this Secret (not in Git).
# The read-only RBAC itself ships with the optimizer chart via Argo CD.
resource "kubernetes_secret_v1" "optimizer_github" {
  metadata {
    name      = "optimizer-github"
    namespace = kubernetes_namespace_v1.platform["finops-system"].metadata[0].name
  }
  data = { GITHUB_TOKEN = var.optimizer_github_token }
}
