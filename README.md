# Kubernetes FinOps & Resource Optimizer

[![CI](https://github.com/hyunsuhahaha/k8s-finops-optimizer/actions/workflows/ci.yml/badge.svg)](https://github.com/hyunsuhahaha/k8s-finops-optimizer/actions/workflows/ci.yml)

Rightsizing recommendations are a solved problem (KRR, VPA, Kubecost). This project focuses on the part
around them: **proving a reduction is safe, shipping it through GitOps, and verifying it afterwards.**

![3D cluster view: every pod as a column on its node, request vs usage vs proposed request](docs/images/cluster-3d.gif)

```
Prometheus ─► recommend (P95×1.2 CPU, max WS×1.25 mem, ≤25%/step)
          ─► safety guard (coverage, revision age, OOM, throttling, HPA/VPA, QoS, LimitRange, drift, open PR)
          ─► helm template diff guard (only resources.requests may change)
          ─► GitHub PR (evidence + risks) ─► human merge ─► Argo CD sync
          ─► k6 before/after on the same profile ─► pass, or revert PR
```

The optimizer has **read-only** cluster RBAC and no database: state is rebuilt from Kubernetes, Prometheus,
Git, GitHub PRs and Argo CD on every request.

## How it works

![Architecture: people, optimizer, read/write integrations, GitOps, cluster, bootstrap](docs/images/architecture.svg)

**In one line:** the cluster is whatever Git says it is (GitOps); the optimizer only *proposes* changes to Git.
It never writes to the cluster.

### What it changes — and what it doesn't
It lowers a workload's **reservation** (`resources.requests`), the CPU/memory the scheduler sets aside for it
whether it is used or not. It does not change what the app actually consumes, does not touch `limits`, and does
not remove nodes. Freed reservation lets more pods fit on the same nodes; money is saved only if nodes are later
removed, so the tool reports cores and bytes, never currency.

### 1. Install it into the cluster (there is no "add cluster" screen)
The optimizer runs **inside** the cluster it optimizes, one instance per cluster, deployed by Argo CD from
[`deploy/charts/optimizer`](deploy/charts/optimizer).
- Kubernetes: its own ServiceAccount with **read-only** RBAC (get/list/watch; no Secrets, no writes).
  Run locally, it falls back to your kubeconfig.
- Metrics: the in-cluster Prometheus URL from its config.
- GitHub: a token scoped to the GitOps repository, mounted from a Secret.
- Terraform is used only to bootstrap this (namespaces, Argo CD, the Secrets, the root app). It is **not** what PRs change.

### 2. Register workloads explicitly (opt-in)
A Deployment can only get PRs if the config says which Git file controls it —
[`deploy/platform/optimizer-values.yaml`](deploy/platform/optimizer-values.yaml):

```yaml
workloads:
  - namespace: workloads
    deployment: backend-api
    valuesFile: deploy/workloads/backend-api/values.yaml   # the file a PR edits
    containers: { app: resources.requests }                # the key path inside it, per container
    chartPath: deploy/charts/testapp                       # used to render before/after
    releaseName: backend-api
    argoApp: backend-api                                   # used to confirm the sync
```
Unregistered Deployments are still analysed, but shown as *unregistered* and never get a PR.
StatefulSets, DaemonSets and system namespaces are excluded.

### 3. Analyse on demand (no database)
Every dashboard load or *Re-analyse* reads live state and recomputes:
- **Kubernetes API** — Deployments, pods, current requests/limits, HPA/VPA, rollout state.
- **Prometheus** — CPU/memory usage over the observation window, throttling, OOM kills, restarts.
- **GitHub / Argo CD** — the values in Git, open PRs, sync status (drift check).

Recommendation: CPU = P95 × 1.2, memory = peak working set × 1.25, at most −25 % per step, never increased by a PR.
Then the safety guard runs; any failed check blocks the PR (details in [docs/](docs)).

### 4. "Create PR"
1. Re-analyse and re-run the safety guard (state may have changed since the page loaded).
2. Read `values.yaml` from `main` through the GitHub API and change only the request numbers:
   ```diff
    resources:
      requests:
   -    cpu: 750m
   -    memory: 384Mi
   +    cpu: 570m
   +    memory: 288Mi
      limits:            # untouched
   ```
3. `helm template` the chart with the old and new values and compare. If anything other than
   `resources.requests` would change, abort.
4. Commit to a new branch and open a PR whose body carries the evidence: usage stats, the arithmetic,
   every safety check and the risks. **Then stop. A human reviews and merges; there is no auto-merge.**

### 5. After the merge
- Argo CD syncs the change; pods roll with the new requests.
- The optimizer confirms the live requests equal the PR's values and the rollout finished.
- k6 runs the same load profile as before the change and compares throughput, P95 latency and error rate.
  This is automatic for workloads with a `loadTest` entry: the optimizer measures a baseline when it opens the
  PR, then measures again after the rollout settles. A failed run is repeated once; only two failures in a row
  count. The result is posted as a PR comment. k6 runs as a process in the optimizer pod, so RBAC stays read-only.
- While a PR is open the workload keeps running: the optimizer re-analyses it every few minutes and comments
  **"Evidence changed — do not merge as is"** if the PR's values no longer follow the policy, a relevant safety
  check now fails, or main changed under it (and again when the evidence supports it). It never closes or edits
  the PR. See [E7](docs/05-experiments.md).
- If validation fails, the optimizer opens a revert PR by itself (or press *Revert*). It restores the previous
  values through the same Git → merge → Argo CD path, never `kubectl patch` or `rollout undo`. **Merging the
  revert is still a human decision**, and the revert is checked against the original baseline after it lands.

**Prerequisite:** the target app must be deployed from Helm values in Git via Argo CD. An app applied by hand with
`kubectl` has no Git file to change, so the optimizer can analyse it but cannot open a PR for it.

## Layout
| Path | What |
|---|---|
| `docs/` | Architecture, ADRs, metrics/algorithm/safety, threat model, benchmark method, experiment log |
| `infra/terraform/` | Bootstrap: namespaces, Argo CD (Helm), repo + optimizer secrets, root app-of-apps |
| `deploy/apps/` | Argo CD Applications (monitoring, workloads, optimizer, experiment) |
| `deploy/charts/` | `testapp` (standard chart the optimizer supports) and `optimizer` |
| `deploy/workloads/*/values.yaml` | Desired state the optimizer edits via PRs |
| `optimizer/` | Go backend (`internal/{recommend,safety,metrics,kube,gitops,engine,api}`) |
| `dashboard/` | React + TypeScript UI (served by the optimizer) |
| `testapp/` | HTTP app with controllable CPU / memory / latency |
| `loadtest/k6/`, `scripts/loadtest.ps1` | Same-profile load test as an in-cluster Job |
| `results/` | Raw k6 summaries from the recorded runs |

## Run it locally (Windows, Docker Desktop)
```powershell
.\scripts\install-tools.ps1          # portable Go, Node, Helm, Terraform, k3d, k6 (no admin)
. .\scripts\env.ps1
k3d cluster create finops --servers 1 --agents 1 --api-port 127.0.0.1:6550 --k3s-arg "--disable=traefik@server:0"
docker build -t finops/testapp:0.2.0 testapp; k3d image import finops/testapp:0.2.0 -c finops
docker build -f optimizer/Dockerfile -t finops/optimizer:0.5.0 .; k3d image import finops/optimizer:0.5.0 -c finops
$env:TF_VAR_gitops_repo_token = "<read token>"; $env:TF_VAR_optimizer_github_token = "<repo-scoped PR token>"
terraform -chdir=infra/terraform init; terraform -chdir=infra/terraform apply
kubectl -n finops-system port-forward svc/optimizer 18090:80   # dashboard: http://127.0.0.1:18090
```
Validation: `.\scripts\loadtest.ps1 -Workload <name> -Label before|after`, then
`optimizer validate -deploy <name> -pr <n> -before <file> -after <file> -comment`.

## Verified on a real k3d (k3s v1.35) cluster
See [docs/05-experiments.md](docs/05-experiments.md) for the recorded runs, including the failure + revert path.

### Dashboard

Korean by default (English toggle), dark-first with a light theme, `Ctrl+K` command palette, keys `1`–`4` for pages.
All screenshots are from the live k3d cluster, not mock data.

**Cluster (3D).** Every running pod is a column on its node: translucent outer = request, solid inner = usage,
teal plate = proposed request. Each node's capacity is split into used / workload idle / cluster idle
(the Datadog/Kubecost split, in cores and bytes, not money). Click a pod for its numbers and the optimizer's verdict.

![Cluster view with a selected pod](docs/images/cluster-3d.png)

**Policy lab.** Move percentile, headroom and step limits; every proposal is recomputed in the browser from the
same Prometheus samples (a port of `recommend.Recommend`). At server values it must match the server, and says so.
Below, raising the step limit from 25 % to 75 % is what actually changes the result — headroom alone does not.

![Policy lab: sliders recompute proposals live](docs/images/policy-lab.gif)

**Workload analysis** — per-pod CPU / memory series with request, proposal and limit lines, and the decision
arithmetic (`target = p95 × h`, `floor = current × 0.75`, `proposed = max(...)`).

![Workload detail](docs/images/workload-detail.png)

**Change history** — each PR's lifecycle (PR → merge → Argo CD → k6 → revert), the request diff and the
before/after latency check. Shown: PR #3 passed validation and was then reverted on purpose (PR #4) to exercise
the revert path; see [docs/05-experiments.md](docs/05-experiments.md).

![Change history](docs/images/changes.png)

**Real failure → automatic revert PR (E6).** Under CPU contention (cpu.weight, no CFS quota) cutting
`checkout-api` from 400m to 300m turned 80 rps at P95 ~150 ms into P95 5 s with 20–46 % errors, with 0 %
CPU throttling. The optimizer measured the baseline when it opened the PR, measured again after the merge,
confirmed the failure with a second run, and opened the revert PR. After a human merged it, the recovery
check passed (P95 145 ms, 0 errors). Details, calibration and caveats: [E6](docs/05-experiments.md).

![Automatic revert PR on the Change history page](docs/images/auto-revert.png)

<details><summary>More: full overview page, light theme, policy lab still</summary>

![Overview, full page](docs/images/overview-full.png)
![Light theme](docs/images/cluster-3d-light.png)
![Policy lab](docs/images/policy-lab.png)

</details>

Screenshots and GIFs are regenerated with `scripts/capture-screenshots.mjs` (headless Edge via Playwright).
Design notes and market research: [docs/06-ui-research.md](docs/06-ui-research.md).

## Not in the MVP (on purpose)
Node autoscaling, scheduler changes, HPA/VPA tuning, live in-place resizing, cost (OpenCost is Phase 4),
LLM recommendations, multi-cluster, any database or message broker. Reduced requests are reported as
**released request allocation**, never as money saved.
