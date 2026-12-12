# Threat Model, Implementation Plan, Benchmark Methodology

## Threat model
| Asset | Threat | Mitigation |
|---|---|---|
| GitHub token | leak via logs/state/Git | env/Secret only, never logged; fine-grained token scoped to the GitOps repo (contents+PR write) |
| Cluster | optimizer compromise → cluster changes | ClusterRole with get/list/watch only; no Secrets access |
| Desired state | malicious/buggy edit of unrelated values | only registered YAML paths edited; `helm template` diff must touch only `resources.requests` |
| Stale recommendation | applying after Git/live changed | re-verify Git revision + live requests right before PR |
| Dashboard | unauthenticated access | bound to localhost / cluster-internal; never exposed publicly in MVP |
| Terraform state | contains Argo CD admin secret hash | local state, `.gitignore`d |

## Implementation plan (status tracked in README)
1. Bootstrap: k3d cluster, Terraform → Argo CD + root app.
2. Test workload (`testapp`, Go HTTP with controllable CPU/memory/latency) + kube-prometheus-stack.
3. Discovery, 4. Recommendation, 5. Safety, 6. GitHub PR, 7. Argo CD status, 8. k6 validation,
9. Dashboard, 10. E2E.

## Benchmark methodology
- Same k6 script, same constant-arrival-rate (`RATE` rps, `DURATION`), same testapp params.
- 30 s warm-up stage excluded from metrics (separate scenario tag).
- Before = run on current config; After = run once Argo CD synced and rollout complete.
- Pass criteria (configurable): throughput ≥ 95% of target, P95 latency ≤ before × 1.2 and ≤ SLO,
  error rate ≤ 1%, no new OOMKill, no restarts.
- A deliberate failure case: shrink memory-hungry workload below working set → OOM → revert PR.
- Local single-machine results are noisy and not representative of production; reported as such.
