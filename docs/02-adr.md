# Architecture Decision Records

Each ADR: decision · alternatives · trade-off · current scope · when to revisit.

## ADR-001 Single Go backend, no Operator/CRD
- **Decision**: one Go binary exposing REST + serving the built dashboard.
- **Alternatives**: Kubernetes Operator with an `OptimizationRequest` CRD; microservices.
- **Trade-off**: continuous reconciliation is Argo CD's job; a controller would duplicate it and
  require write RBAC. We lose declarative "optimization requests as objects".
- **Revisit when**: scheduled/continuous optimization across many clusters is required.

## ADR-002 No database
- **Decision**: state is re-derived from Kubernetes, Prometheus, Git, GitHub, Argo CD.
- **Alternatives**: SQLite/PostgreSQL for history.
- **Trade-off**: long-term trend of recommendations is not stored; queries hit upstream APIs.
- **Revisit when**: need history beyond PRs, or API rate limits become an issue.

## ADR-003 k3d (k3s in Docker) for local cluster
- **Decision**: k3d on Docker Desktop.
- **Alternatives**: k3s in WSL2 directly, kind, minikube.
- **Trade-off**: k3d is real k3s (spec requirement) and is reproducible on Windows/Mac; adds a Docker
  network layer (port mapping for ingress).
- **Revisit when**: moving to a real cloud cluster (EKS/GKE) — only kubeconfig changes.

## ADR-004 Terraform bootstraps, Argo CD owns the rest
- **Decision**: Terraform (helm + kubernetes providers) installs Argo CD, platform namespaces, and the
  root "app-of-apps" Application. Everything else is an Argo CD Application from Git.
- **Alternatives**: Terraform for everything; `kubectl apply` scripts; Argo CD only.
- **Trade-off**: two tools, but no resource is managed by both. The root Application is a CR that needs
  Argo CD CRDs, so bootstrap is two-stage (stage 1: Argo CD chart; stage 2: root app, `depends_on`).
- **Revisit when**: cloud phase — Terraform additionally manages node pools (Phase 3).

## ADR-005 Edit Helm values via GitHub PR, never patch the cluster
- **Decision**: optimizer writes only to Git through a PR; humans merge; Argo CD applies.
- **Alternatives**: direct `kubectl patch`; VPA in `Auto` mode.
- **Trade-off**: slower loop, but full review/audit trail and no drift fight with Argo CD self-heal.

## ADR-006 Own recommendation logic (P95×1.2 CPU, max WS×1.25 memory) instead of embedding KRR
- **Decision**: small in-process implementation, policy-driven via config.
- **Alternatives**: run KRR (Python) as a job and parse its JSON.
- **Trade-off**: KRR's "simple" strategy uses the same idea; reimplementing ~100 lines avoids a Python
  runtime and lets the safety guard use the same intermediate stats (coverage, revisions, replicas).
  The `Recommender` interface allows swapping in KRR later.

## ADR-007 Comparison with existing tools
| Tool | What it does | Gap we fill / reuse |
|---|---|---|
| KRR | Prometheus-based CPU/memory request recommendation (P95 / max+buffer) | No safety gate, no PR, no validation. Reuse: algorithm idea. |
| VPA | Recommender + updater that mutates pods | Live mutation, conflicts with HPA on CPU/mem, no review. Excluded workloads with VPA. |
| OpenCost | Cost allocation per container/namespace | We do not claim money savings in MVP; OpenCost is Phase 4. |
| AWS K8sResourceResizer (sample) | Prometheus analysis → GitHub PR | No pre-PR drift/manifest-diff gate and no post-merge performance validation/revert loop. |

## ADR-008 k6 run as a Kubernetes Job inside the cluster
- **Decision**: the optimizer does not run k6; a Job (same script, same params) is launched by a
  helper script, results stored as JSON. Optimizer read-only RBAC is preserved.
- **Trade-off**: validation trigger is a script in MVP, not a dashboard button with cluster-write power.
