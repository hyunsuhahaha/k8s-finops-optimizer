# Kubernetes FinOps & Resource Optimizer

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
docker build -f optimizer/Dockerfile -t finops/optimizer:0.3.0 .; k3d image import finops/optimizer:0.3.0 -c finops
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
