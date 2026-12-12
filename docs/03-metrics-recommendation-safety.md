# Metrics Collection, Recommendation Algorithm, Safety Policy

## Metrics (verified against installed versions at runtime — see `scripts/verify-metrics`)
| Purpose | PromQL (per container) |
|---|---|
| CPU usage (mcores) | `rate(container_cpu_usage_seconds_total{namespace,pod,container}[5m])*1000` — `rate()` handles counter resets |
| Memory working set | `container_memory_working_set_bytes{...}` |
| Throttling ratio | `increase(container_cpu_cfs_throttled_periods_total[w]) / increase(container_cpu_cfs_periods_total[w])` |
| Requests/limits | `kube_pod_container_resource_requests{resource="cpu"/"memory"}` |
| Restarts | `kube_pod_container_status_restarts_total` |
| OOM | `kube_pod_container_status_last_terminated_reason{reason="OOMKilled"}` |

Rules:
- Queries filter `container!="", container!="POD", image!=""` to drop cgroup aggregates and dedupe.
- If the same series appears from two scrape jobs, `max by (namespace,pod,container)` is applied.
- Range queries use `step = 1m` (demo) / `5m` (default). **Missing samples are never filled with 0**:
  coverage = observed samples / expected samples; below `minCoverage` → recommendation withheld.
- Pods are mapped to Deployment via ownerReferences (Pod → ReplicaSet → Deployment), never by name.
  Historical pods that no longer exist are mapped via the ReplicaSet name label
  `kube_pod_owner` / RS `pod-template-hash`; if unresolvable they are excluded and reported.
- Only the **current Deployment revision** window is used: samples from pods of the current ReplicaSet
  since its creation. If that window is shorter than `minObservation`, the recommendation is withheld.

## Recommendation
Per container, across all replicas of the current revision:
- `cpuP95` = P95 over all per-pod samples (pooled, so the busiest replica dominates the tail).
- `memMax` = max working set over all samples.
- target CPU = `cpuP95 × cpuHeadroom (1.2)`, rounded up to `cpuStepMilli (10m)`, ≥ `minCpuMilli`.
- target Mem = `memMax × memHeadroom (1.25)`, rounded up to `memStepMiB (8Mi)`, ≥ `minMemMiB`.
- applied = `max(target, current × (1 − maxStepDown 0.25))` — at most 25% decrease per change.
- If usage P95 > current request → **Underprovisioned** (shown, never auto-PR'd in MVP).
- Applied request must be ≤ existing limit; limits are never changed.
- "Reduction" is reported as **request allocation**, not money.

## Safety Policy (any hit → no reduction PR; reason shown)
| Check | Source |
|---|---|
| Observation window < min or coverage < min | Prometheus |
| OOMKilled last-terminated reason, or restarts increased in window | KSM |
| Throttling ratio > `maxThrottleRatio` (CPU only blocked) | cAdvisor |
| Deployment revision changed within window | K8s API (RS creation time) |
| Replica count changed / not all replicas ready | K8s API |
| HPA or VPA targets the Deployment | K8s API (autoscaling/v2, VPA CRD if present) |
| ResourceQuota / LimitRange `min` would be violated | K8s API |
| QoS class would change (e.g. Guaranteed → Burstable) | computed |
| Git value ≠ live request (drift) | Git + K8s API |
| Open optimizer PR exists | GitHub |
| Proposed request > limit | computed |

Notes:
- HPA: `utilization = usage / request`. Halving requests doubles observed utilization and can double
  replicas — hence HPA workloads are excluded.
- OOM: KSM exposes only the **last** terminated reason per container; an OOM older than the last restart
  is invisible. "Not observed" ≠ "did not happen"; the UI states this.
