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

## E5 — Failure path under CPU contention (cache-heavy, PRs #3 and #4)
Setup (all via Git except the node limit): agent node container limited to 2 CPUs (`docker update --cpus 2`),
4 × `noisy-neighbor` pods burning 1000m each on that node, `cache-heavy` pinned there, k6 pinned to the server node.

| Step | Result |
|---|---|
| PR #3 from an idle window | CPU P95 22m → step-limited 400m→300m, 320Mi→256Mi |
| Calibration (45 s each, 400m) | 20–100 rps: P95 26–72 ms, 0 errors; 120 rps: P95 169 ms (saturation knee ≈100–120 rps) |
| Re-analysis after the load peak | **Underprovisioned** (CPU P95 523m > 400m): the optimizer itself would now refuse the reduction |
| Merge #3 anyway (deliberate) → Argo CD | applied in 61 s |
| Validation 100 rps, 2 m | before P95 71.5 ms / after 73.6 ms, 0 errors → **passed** |
| Revert via `POST /api/prs/3/revert` → PR #4 | diff restores exactly 400m/320Mi; merged → Argo CD restored live requests in 51 s |
| A/B at the knee, 115 rps | 300m: P95 93.5 ms · 400m: P95 170.6 ms (0 errors both) |

**Outcome: a performance failure caused by the request reduction was _not_ reproduced.** With a node-wide CFS
quota, whole-node throttling dominates latency, and run-to-run noise near the knee (~2×) exceeds any effect of a
25 % cpu.weight change. The revert path (PR #4 → Argo CD restore) was exercised for real, but no run produced a
genuine validation failure. The earlier "failures" (E4) were app configuration bugs.

Findings to act on:
- A recommendation made before a peak is seen can be wrong. The optimizer detects this on re-analysis, but an
  **already-open PR is not re-checked**. Next step: re-evaluate open PRs and comment "evidence changed".
- Single-run validation near saturation is too noisy; use ≥3 alternating runs and compare distributions.
- A reliable failure demo needs contention where weights matter (no node-wide quota, enough neighbor demand to
  saturate the node's real cores). Not done locally, to avoid saturating the laptop.

Teardown: neighbors scaled to 0 via Git; `docker update --cpus 0` removed the node limit.

## E6 — Real failure, automatic validation and automatic revert PR (checkout-api, PRs #5–#8)
Goal: make the failure E5 could not produce, and run the whole loop without a human starting any test:
PR → baseline k6 → (human merge) → Argo CD → k6 after → compare → revert PR → (human merge) → recovery check.

**Setup.** A dedicated k3d agent `k3d-exp-0`, pinned to 2 host cores with `--cpuset-cpus 10-11` (no CFS
quota, so cgroup `cpu.weight` decides who gets CPU), all other k3d containers moved to cores 0-9, node tainted
`finops.io/experiment` so only experiment pods land there. On it: `checkout-api` (registered, 400m request,
1000m limit, 5 ms CPU per request), 6 × `noisy-neighbor` (400m request, want 1000m each), and an unregistered
twin `checkout-ab` at 300m for A/B calibration. k6 runs from the optimizer pod on the server node.
Moving to the dedicated node was needed: on the shared agent, Argo CD, Prometheus and other workloads
made neighbor CPU swing between 0.15 and 1.4 cores, so the contention was not stable.

**Calibration (60 s, 15 s warm-up, alternating 400m / 300m).**

| rps | 400m P95 / errors | 300m P95 / errors |
|---|---|---|
| 20 | 27, 67 ms / 0 % | 35, 34 ms / 0 % |
| 40 | 1,774, 42 ms / 0 % | 73, 80 ms / 0 % |
| 60 | 723, 85 ms / 0 % | 623, 404 ms / 0 % |
| 65 | 355, 1,029 ms / 0 % | 5,014 ms / **60 %**, 231 ms / 0 % |
| 80 | 2,920 ms / 0.1 %, 429 ms / 0 % | 5,075 ms / **75 %**, 5,037 ms / **42 %** |

Below ~65 rps the two are indistinguishable (noise > effect). At 80 rps 300m fails hard in both runs (k6
timeouts at 5 s), while 400m keeps throughput and errors near zero. The validation profile was set to **80 rps**.

**Run 1 (0.4.1, single measurement) — PRs #5 / #6.**

| Step | Result |
|---|---|
| Analysis after a fresh 10 m window | Overprovisioned, all safety checks pass → 400m→300m, 128Mi→96Mi |
| `POST …/optimize` → PR #5 | baseline posted automatically: 80 rps, P95 133.8 ms, 0 % errors |
| Human merge → Argo CD | live 300m/96Mi |
| Automatic validation (no human action) | **failed**: 74.4 rps, P95 5,032.8 ms, errors 46.1 %; throttling 0 % |
| Automatic revert | revert PR #6 opened by the optimizer, comment on #5; diff restores exactly 400m/128Mi |
| Human merge #6 → Argo CD | live 400m/128Mi |
| Automatic recovery check | **failed**: 78.6 rps, P95 1,867 ms, 0 % errors |
| 3 manual runs a few minutes later (400m) | P95 127.8 / 118.0 / 114.5 ms, 0 % errors |

The recovery "failure" was the check, not the system: it measured the new pod 20 s after rollout, before
it settled under contention. The same mistake on an optimize PR would open a revert PR for a change that is fine.

**Fix (0.4.2).** `settle` 20 s → 60 s, and a failed run is repeated once after `confirmDelay` (60 s); the
change counts as failed only if both runs fail. The PR comment shows both. Unit tests and `go vet` pass.

**Run 2 (0.4.2, confirmation) — PRs #7 / #8.**

| Step | Result |
|---|---|
| Fresh window → PR #7 | baseline automatic: 80 rps, P95 154.0 ms, 0 % errors |
| Human merge → Argo CD → automatic validation | run 1 P95 4,353.7 ms / 19.8 % errors; run 2 P95 5,000.5 ms / 23.8 % errors → **failure confirmed** |
| Automatic revert | revert PR #8 opened; comment on #7 |
| Human merge #8 → Argo CD → automatic recovery check | run 1 P95 275.6 ms (over the 250 ms SLO); run 2 P95 145.4 ms, 80 rps, 0 % → **passed**, first run marked transient |

![Change history after run 2](images/auto-revert.png)

**What this shows.** Under weight-based contention a 25 % request cut on a CPU-bound service can turn a
healthy 80 rps (P95 ~150 ms) into timeouts (P95 5 s, 20–46 % errors) with **zero CFS throttling** — the
signal people usually watch would have said "fine". Usage-based rightsizing from a quiet window cannot see
this; only a post-change load test does. The loop caught it twice without a human starting anything, and
each time the optimizer stopped at an open revert PR. Merging stayed human.

Limits: one service, one machine, two runs; the threshold (80 rps) was chosen from calibration to sit
between the two capacities, so this demonstrates the mechanism, not how often it happens in production.
Two runs are better than one but still a small sample; near saturation the noise is about ×10 (see 400m
at 40–65 rps above).

Teardown: neighbors and the A/B twin scaled to 0 via Git; `k3d-exp-0` deleted; all k3d containers back to
all host cores.

## E7 — Open-PR recheck (checkout-api, PR #9)
Goal: a PR is opened from one analysis but merged later; check that the optimizer notices when the evidence
changes in between, and only warns (no close, no edit).

| Step | Result |
|---|---|
| 0.5.0 deployed, recheck every 1 m | log: `recheck: on (every 1m0s)` |
| Idle window 13:44–14:24 (CPU P95 16m) → `POST …/optimize` | PR #9: 400m→300m, 128Mi→96Mi |
| Automatic baseline k6, 80 rps for 60 s | P95 6.5 ms, 0 errors (uncontended node) |
| Next recheck, 14:27 | **comment "Evidence changed — do not merge as is"**: CPU policy target now 310m (P95 255m × 1.2) > 300m |
| 4-minute 80 rps peak (`scripts/loadtest.ps1`) | analysis: CPU P95 534m, target 650m; state stays stale, no further comment |
| Reviewer closes #9 | the optimizer never touched the PR |

![Recheck warning on the Change history page](images/recheck.png)

Findings:
- The warning fired from the **automatic baseline alone**, before the peak. That is consistent: 80 rps × 5 ms
  needs ~400m, so the PR's 300m was below what its own validation profile uses — the same mismatch that failed
  in E6, now caught before merge. It also means any PR whose load-test rate exceeds what the reduced request
  covers will be flagged right after its baseline. If the profile is not realistic traffic, lower the rate.
- One comment per state change keeps the PR quiet, but in 0.5.0 the comment kept its first numbers (310m) while
  the live analysis later said 650m. **Fixed in 0.5.1:** while a PR stays stale and the reasons change, the
  existing warning is edited in place ("flagged since …, updated …"); edits do not notify, a recovery still
  posts a new comment. Live re-run (PR #10, fresh window): 15:14Z warning at target 460m after the baseline →
  4-minute 80 rps peak → 15:16Z the same comment (id unchanged, `updated_at` moved) shows 610m (P95 503m),
  matching the live analysis; still exactly one recheck comment. No further edits while the numbers held.
- "Not enough data" (new ReplicaSet, coverage) is no verdict and posts nothing; covered by unit tests, not
  exercised live here.

## Git authorship note
Commits up to `8509360` were made with the global git email, which GitHub maps to a different account
(`sufkdkes`). All authentication (push, PRs, API) used `hyunsuhahaha`. The repo-local identity is now the
`hyunsuhahaha` noreply address.
