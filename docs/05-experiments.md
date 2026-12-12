# Experiment Log (local k3d, 2026-12-12)

Environment: Windows 11, Docker Desktop, k3d v5.9.0 → k3s v1.35.5 (1 server + 1 agent), Argo CD chart 10.20.9
(v3.6.6), prometheus chart 31.2.0 (Prometheus v3.17, kube-state-metrics, cAdvisor via kubelet), k6 v2.4.0.
Demo-mode policy: 2h window, 10m minimum revision age, 30s step. **Demo numbers; not long-term production evidence.**

## E0 — Bootstrap and metric verification
- `terraform apply` installed Argo CD + root app; Argo CD synced monitoring and 4 workloads (all Healthy).
- Every metric in docs/03 was present for the `workloads` namespace except
  `kube_pod_container_status_last_terminated_reason`, which only appears after a container has terminated —
  handled as "not observed" (never as "did not happen").
- Second `terraform plan` after Argo CD had synced everything: only the new optimizer Secret to add
  → no resource is co-owned by Terraform and Argo CD.

## E1 — Happy path: backend-api (PR #1)
| Step | Result |
|---|---|
| Recommendation (incl. a 100 rps load peak in window) | CPU P95 277m, mem max 51Mi → target 340m/64Mi; step-limited to **1000m→750m, 512Mi→384Mi** |
| Duplicate PR attempt | 422 `No open optimizer PR: PR #1 is open` |
| Stale revision (`gitRevision` mismatch) | 409 `git moved … re-analyze` |
| HPA workload (`web-hpa`) | 422 `Not managed by HPA/VPA` |
| PR diff | 4 lines in `deploy/workloads/backend-api/values.yaml`; limits untouched; `helm template` guard passed |
| Merge → Argo CD | live request 750m after **66 s**, rollout complete, Argo revision = merge commit |
| k6 100 rps, 2 m, 30 s warm-up | before P95 4.5 ms / after 4.6 ms, 0 errors, 100 rps both → **passed**, posted as PR comment |

Bug found during E1: the validator applied PromQL's `@` modifier to an aggregate expression; the restart
check came back "unknown" and failed closed. Fixed by using the query API's `time` parameter. The false
failure comment was left on the PR with a correction.

## E2 — Restart resilience
Deleted the optimizer pod; the new pod rebuilt PR #1 (merged, applied, 2 validations, last passed) and
PR #2 (closed) purely from GitHub + Argo CD + the cluster.

## E3 — Read-only RBAC (`kubectl auth can-i --as=system:serviceaccount:finops-system:optimizer`)
`list deployments` yes · `list applications.argoproj.io` yes · `patch deployments` no · `delete pods` no ·
`get secrets` no · `create jobs` no · `patch applications` no.

## E4 — Test-app and experiment-design bugs found (and why they matter)
1. `BASE_MEM_MIB` ballast was garbage-collected (a local slice kept alive only until `ListenAndServe`), so
   working sets fell to ~3 Mi. Fixed in testapp 0.2.0. Recommendations made on 0.1.0 data were based on the
   start-up peak only.
2. With the ballast fixed, `cache-heavy` (200 Mi live heap, 320 Mi limit) was OOMKilled under load: Go's
   default GC target is ~2× live heap. This was **not** caused by the request change, so PR #2 (opened from
   idle data) was closed as "evidence invalidated" and `GOMEMLIMIT=250MiB` was set through Git first.
   Lesson: validate that the baseline is healthy before attributing a failure to the optimization.

## E5 — Failure path under CPU contention
See below (filled in when run).
