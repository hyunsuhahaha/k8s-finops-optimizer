# Architecture Design

## Goal
Not "another recommender". The value is the **workflow**: rightsizing recommendation →
safety guard → GitOps PR → Argo CD sync → before/after performance validation → revert PR on failure.

## Components

```
                 ┌──────────────┐  PromQL (HTTP API)   ┌──────────────┐
                 │  Prometheus  │◄─────────────────────│              │
                 │ + KSM + cAdv │                      │  Optimizer   │──── read-only client-go ───► Kubernetes API
                 └──────────────┘                      │  (Go, single │
                                                       │   binary)    │──── git clone/commit/push ─► GitHub repo
  React dashboard ──── REST /api/* ───────────────────►│              │──── REST ─► GitHub PR API
                                                       └──────────────┘──── REST ─► Argo CD API (read)
                                                              │
                                     k6 job results (JSON) ◄──┘ validation
  GitHub repo (Helm values) ──► Argo CD ──► test workloads (Helm)
```

| Concern | Owner |
|---|---|
| Live workload state | Kubernetes API |
| Time-series usage | Prometheus |
| Desired state | Git (Helm values) |
| Change request / review history | GitHub PR |
| Deployment status | Argo CD |
| Validation results | Versioned JSON files committed in the PR branch / PR comment |

The optimizer **never** writes to the cluster. It has no DB; on restart it re-derives state
from the systems above (open PRs are found by branch prefix `optimizer/<ns>/<deploy>`).

## Local environment
- k3s runs inside Docker via **k3d** (Windows host; k3s itself does not run natively on Windows).
  This is still real k3s: same API server, scheduler, kubelet/cAdvisor.
- No cloud resources are created.

## Request flow (optimize)
1. `GET /api/workloads` — discovery + metrics + recommendation + safety evaluation.
2. `POST /api/workloads/{ns}/{name}/optimize`
   1. Recompute recommendation (never trust a cached one).
   2. Fetch latest Git revision; parse values file; compare Git requests with live requests (drift check).
   3. Check no open PR for the workload.
   4. Create branch, edit only the registered YAML paths, run `helm template` before/after and
      diff: only the expected `resources.requests` lines may change.
   5. Push and open PR with evidence. No auto-merge.
3. After human merge, Argo CD syncs; optimizer reports PR / sync / live-request status.
4. `POST /api/workloads/{ns}/{name}/validate` triggers k6 comparison; on failure, `POST .../revert`
   opens a revert PR that restores the previous values.
