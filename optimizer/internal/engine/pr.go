package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/kube"
)

// Error kinds the API maps to HTTP status codes.
var (
	ErrBlocked  = errors.New("blocked by safety policy")
	ErrStale    = errors.New("stale recommendation")
	ErrConflict = errors.New("conflict")
)

type ContainerChange struct {
	Path   string          `json:"path"`
	Before gitops.Requests `json:"before"`
	After  gitops.Requests `json:"after"`
}

// PRMeta is embedded in the PR body so that state can be rebuilt from GitHub after a restart.
type PRMeta struct {
	Kind       string                     `json:"kind"` // optimize | revert
	Namespace  string                     `json:"namespace"`
	Deployment string                     `json:"deployment"`
	ArgoApp    string                     `json:"argoApp"`
	ValuesFile string                     `json:"valuesFile"`
	BaseSHA    string                     `json:"baseSha"`
	Containers map[string]ContainerChange `json:"containers"`
	RevertOf   int                        `json:"revertOf,omitempty"`
}

const metaTag = "finops-optimizer"

var metaRe = regexp.MustCompile(`<!-- ` + metaTag + ` (\{.*?\}) -->`)

func ParseMeta(body string) (*PRMeta, bool) {
	m := metaRe.FindStringSubmatch(body)
	if m == nil {
		return nil, false
	}
	var pm PRMeta
	if json.Unmarshal([]byte(m[1]), &pm) != nil {
		return nil, false
	}
	return &pm, true
}

type OptimizeResult struct {
	PR     *gitops.PR `json:"pr"`
	Branch string     `json:"branch"`
	Meta   PRMeta     `json:"meta"`
}

// Optimize opens a reduction PR. expectedRevision is the Git revision the caller saw; if Git moved
// since, the recommendation is stale and nothing is created.
func (e *Engine) Optimize(ctx context.Context, ns, name, expectedRevision string) (*OptimizeResult, error) {
	reg := e.Cfg.Find(ns, name)
	if reg == nil {
		return nil, fmt.Errorf("%w: %s/%s is not registered", ErrBlocked, ns, name)
	}
	a, err := e.AnalyzeOne(ctx, ns, name) // fresh analysis, never a cached one
	if err != nil {
		return nil, err
	}
	if !a.Safety.Allowed {
		return nil, fmt.Errorf("%w: %s", ErrBlocked, strings.Join(a.Safety.Reasons, "; "))
	}
	if a.GitRevision == "" {
		return nil, fmt.Errorf("%w: git revision unknown", ErrBlocked)
	}
	if expectedRevision != "" && expectedRevision != a.GitRevision {
		return nil, fmt.Errorf("%w: git moved from %.7s to %.7s; re-analyze", ErrStale, expectedRevision, a.GitRevision)
	}

	file, err := e.GH.GetFile(ctx, reg.ValuesFile, a.GitRevision)
	if err != nil {
		return nil, err
	}
	meta := PRMeta{Kind: "optimize", Namespace: ns, Deployment: name, ArgoApp: reg.ArgoApp, ValuesFile: reg.ValuesFile,
		BaseSHA: a.GitRevision, Containers: map[string]ContainerChange{}}
	newVals := file.Content
	want := map[string]gitops.Requests{}
	for _, ca := range a.Containers {
		path := reg.Containers[ca.Name]
		before := *ca.GitRequests
		after := gitops.Requests{CPUMilli: ca.ProposedCPU, MemBytes: ca.ProposedMem}
		if after == before {
			continue
		}
		newVals, err = gitops.WriteRequests(newVals, path, after)
		if err != nil {
			return nil, err
		}
		meta.Containers[ca.Name] = ContainerChange{Path: path, Before: before, After: after}
		want[ca.Name] = after
	}
	if len(meta.Containers) == 0 {
		return nil, fmt.Errorf("%w: nothing to change", ErrBlocked)
	}
	if err := e.renderCheck(ctx, a.GitRevision, reg.ChartPath, reg.ReleaseName, ns, file.Content, newVals, want); err != nil {
		return nil, fmt.Errorf("manifest validation failed: %w", err)
	}

	title := fmt.Sprintf("optimizer: rightsize %s/%s requests", ns, name)
	res, err := e.openPR(ctx, meta, file.SHA, newVals, title, optimizeBody(a, meta, e.Cfg.DemoMode))
	if err == nil {
		e.startBaseline(res.PR.Number, reg) // measure the "before" values while they are still live
	}
	return res, err
}

func (e *Engine) renderCheck(ctx context.Context, sha, chartPath, release, ns string, oldV, newV []byte, want map[string]gitops.Requests) error {
	dir, err := e.GH.Checkout(ctx, sha)
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	return gitops.RenderCheck(ctx, e.Cfg.HelmBinary, gitops.ChartDir(dir, chartPath), release, ns, oldV, newV, want)
}

func (e *Engine) openPR(ctx context.Context, meta PRMeta, blobSHA string, newVals []byte, title, body string) (*OptimizeResult, error) {
	// re-verify immediately before writing: base must not have moved and no PR may be open
	head, err := e.GH.HeadSHA(ctx)
	if err != nil {
		return nil, err
	}
	if head != meta.BaseSHA {
		return nil, fmt.Errorf("%w: base branch moved during validation (%.7s → %.7s)", ErrStale, meta.BaseSHA, head)
	}
	open, err := e.GH.ListPRs(ctx, "open")
	if err != nil {
		return nil, err
	}
	for _, pr := range open {
		if strings.HasPrefix(pr.Head.Ref, BranchPrefix(meta.Namespace, meta.Deployment)) {
			return nil, fmt.Errorf("%w: PR #%d already open for this workload", ErrConflict, pr.Number)
		}
	}
	mj, _ := json.Marshal(meta)
	body += fmt.Sprintf("\n\n<!-- %s %s -->\n", metaTag, mj)
	branch := fmt.Sprintf("%s%s-%d", BranchPrefix(meta.Namespace, meta.Deployment), meta.Kind, e.Now().Unix())
	if err := e.GH.CreateBranch(ctx, branch, meta.BaseSHA); err != nil {
		return nil, err
	}
	if err := e.GH.PutFile(ctx, branch, meta.ValuesFile, blobSHA, title, newVals); err != nil {
		e.GH.DeleteBranch(ctx, branch)
		return nil, err
	}
	pr, err := e.GH.CreatePR(ctx, title, branch, body)
	if err != nil {
		e.GH.DeleteBranch(ctx, branch)
		return nil, err
	}
	return &OptimizeResult{PR: pr, Branch: branch, Meta: meta}, nil
}

// Revert opens a PR restoring the "before" values of a merged optimize PR. It refuses when the
// current Git values are no longer the ones that PR set (someone changed them since).
func (e *Engine) Revert(ctx context.Context, prNumber int, reason string) (*OptimizeResult, error) {
	pr, err := e.GH.GetPR(ctx, prNumber)
	if err != nil {
		return nil, err
	}
	meta, ok := ParseMeta(pr.Body)
	if !ok || meta.Kind != "optimize" {
		return nil, fmt.Errorf("%w: PR #%d is not an optimizer PR", ErrConflict, prNumber)
	}
	if pr.MergedAt == nil {
		return nil, fmt.Errorf("%w: PR #%d is not merged; close it instead", ErrConflict, prNumber)
	}
	reg := e.Cfg.Find(meta.Namespace, meta.Deployment)
	if reg == nil {
		return nil, fmt.Errorf("%w: workload no longer registered", ErrBlocked)
	}
	head, err := e.GH.HeadSHA(ctx)
	if err != nil {
		return nil, err
	}
	file, err := e.GH.GetFile(ctx, meta.ValuesFile, head)
	if err != nil {
		return nil, err
	}
	newVals := file.Content
	want := map[string]gitops.Requests{}
	rmeta := PRMeta{Kind: "revert", Namespace: meta.Namespace, Deployment: meta.Deployment, ArgoApp: meta.ArgoApp,
		ValuesFile: meta.ValuesFile, BaseSHA: head, Containers: map[string]ContainerChange{}, RevertOf: prNumber}
	for name, ch := range meta.Containers {
		cur, err := gitops.ReadRequests(file.Content, ch.Path)
		if err != nil {
			return nil, err
		}
		if cur != ch.After {
			return nil, fmt.Errorf("%w: %s values changed since PR #%d (now cpu=%dm mem=%dMi)", ErrConflict, name, prNumber, cur.CPUMilli, cur.MemBytes>>20)
		}
		newVals, err = gitops.WriteRequests(newVals, ch.Path, ch.Before)
		if err != nil {
			return nil, err
		}
		rmeta.Containers[name] = ContainerChange{Path: ch.Path, Before: ch.After, After: ch.Before}
		want[name] = ch.Before
	}
	if err := e.renderCheck(ctx, head, reg.ChartPath, reg.ReleaseName, meta.Namespace, file.Content, newVals, want); err != nil {
		return nil, fmt.Errorf("manifest validation failed: %w", err)
	}
	title := fmt.Sprintf("optimizer: revert #%d for %s/%s", prNumber, meta.Namespace, meta.Deployment)
	body := fmt.Sprintf("## Revert of #%d\n\n**Reason:** %s\n\nRestores the requests that were in place before #%d. Merge to let Argo CD roll back via Git (no direct cluster change).\n\n%s",
		prNumber, reason, prNumber, changeTable(rmeta))
	return e.openPR(ctx, rmeta, file.SHA, newVals, title, body)
}

func changeTable(m PRMeta) string {
	var b strings.Builder
	b.WriteString("| Container | CPU request | Memory request |\n|---|---|---|\n")
	for n, c := range m.Containers {
		fmt.Fprintf(&b, "| `%s` | %s → **%s** | %s → **%s** |\n", n,
			gitops.FormatCPU(c.Before.CPUMilli), gitops.FormatCPU(c.After.CPUMilli),
			gitops.FormatMem(c.Before.MemBytes), gitops.FormatMem(c.After.MemBytes))
	}
	return b.String()
}

func optimizeBody(a *Analysis, m PRMeta, demo bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "## Rightsizing `%s/%s`\n\n", m.Namespace, m.Deployment)
	if demo {
		b.WriteString("> ⚠️ **Demo mode**: short observation window. Not representative of long-term production usage.\n\n")
	}
	b.WriteString(changeTable(m))
	fmt.Fprintf(&b, "\nLimits are unchanged. Replicas: %d. Releases **%dm CPU / %dMi memory** of request allocation (not a cost saving: billing changes only if nodes are removed).\n",
		a.Workload.Replicas, a.ReleaseCPUMilli, a.ReleaseMemBytes>>20)
	fmt.Fprintf(&b, "\n### Evidence\nWindow: %s → %s (current revision %s, ReplicaSet `%s`)\n\n",
		a.WindowStart.UTC().Format("2006-01-02 15:04Z"), a.WindowEnd.UTC().Format("2006-01-02 15:04Z"), a.Workload.Revision, a.Workload.CurrentRS)
	b.WriteString("| Container | CPU avg / P95 / max | Mem avg / max | Coverage | Throttled | Policy target |\n|---|---|---|---|---|---|\n")
	for _, c := range a.Containers {
		th := "n/a"
		if c.ThrottleRatio != nil {
			th = fmt.Sprintf("%.1f%%", *c.ThrottleRatio*100)
		}
		fmt.Fprintf(&b, "| `%s` | %.0fm / %.0fm / %.0fm | %.0fMi / %.0fMi | %.0f%% | %s | %dm / %dMi |\n", c.Name,
			c.Stats.CPUAvgMilli, c.Stats.CPUP95Milli, c.Stats.CPUMaxMilli, c.Stats.MemAvgBytes/(1<<20), c.Stats.MemMaxBytes/(1<<20),
			c.Stats.Coverage*100, th, c.Rec.CPU.Target, c.Rec.Memory.Target>>20)
		for _, n := range c.Rec.Notes {
			fmt.Fprintf(&b, "\n- %s", n)
		}
	}
	b.WriteString("\n\n### Safety checks\n")
	for _, c := range a.Safety.Checks {
		mark := "✅"
		if !c.Passed {
			mark = "⛔"
		}
		fmt.Fprintf(&b, "- %s %s — %s\n", mark, c.Name, c.Detail)
	}
	b.WriteString("\n### Risks\n- CPU: lower requests reduce the CPU share under node contention; limits are unchanged so peak bursts are still capped at the old limit.\n- Memory: requests affect scheduling only; OOM depends on the (unchanged) limit, but a node under memory pressure evicts pods exceeding requests first.\n- Validation after merge: k6 compares before/after; a confirmed failure opens a revert PR. While this PR is open it is re-analysed and a comment appears if the evidence changes.\n")
	return b.String()
}

type PRStatus struct {
	PR          gitops.PR           `json:"pr"`
	Meta        *PRMeta             `json:"meta"`
	Argo        *kube.ArgoStatus    `json:"argo,omitempty"`
	Applied     *bool               `json:"applied,omitempty"` // live requests == PR values and rollout complete
	AppliedNote string              `json:"appliedNote,omitempty"`
	Validations []ValidationComment `json:"validations"`
	Baseline    json.RawMessage     `json:"baseline,omitempty"` // k6 summary at the "before" values (optimize PRs)
	Running     string              `json:"running,omitempty"`  // "baseline" | "validation" while k6 runs
	AutoRevert  int                 `json:"autoRevertPr,omitempty"`
	Recheck     *RecheckResult      `json:"recheck,omitempty"` // latest open-PR recheck comment
}

type ValidationComment struct {
	Result  json.RawMessage `json:"result"`
	URL     string          `json:"url"`
	Created string          `json:"created"`
}

var validationRe = regexp.MustCompile(`<!-- finops-validation (\{.*?\}) -->`)

// PRs rebuilds the optimization history from GitHub + Argo CD + live cluster.
func (e *Engine) PRs(ctx context.Context) ([]PRStatus, error) {
	open, err := e.GH.ListPRs(ctx, "open")
	if err != nil {
		return nil, err
	}
	closed, err := e.GH.ListPRs(ctx, "closed")
	if err != nil {
		return nil, err
	}
	inv, err := e.Kube.Discover(ctx, map[string]bool{})
	if err != nil {
		return nil, err
	}
	var out []PRStatus
	for _, pr := range append(open, closed...) {
		meta, _ := ParseMeta(pr.Body)
		st := PRStatus{PR: pr, Meta: meta, Validations: []ValidationComment{}}
		st.PR.Body = ""
		if meta != nil && meta.ArgoApp != "" {
			as := e.Kube.ArgoApp(ctx, e.Cfg.ArgoNamespace, meta.ArgoApp)
			st.Argo = &as
		}
		if meta != nil && pr.MergedAt != nil {
			var w *kube.Workload
			for i := range inv.Deployments {
				if inv.Deployments[i].Namespace == meta.Namespace && inv.Deployments[i].Name == meta.Deployment {
					w = &inv.Deployments[i]
				}
			}
			applied, note := appliedState(w, meta)
			st.Applied, st.AppliedNote = &applied, note
		}
		if cs, err := e.GH.Comments(ctx, pr.Number); err == nil {
			for _, c := range cs {
				if m := baselineRe.FindStringSubmatch(c.Body); m != nil {
					st.Baseline = json.RawMessage(m[1])
				}
				if m := autoRevertRe.FindStringSubmatch(c.Body); m != nil {
					var ar struct {
						RevertPR int `json:"revertPr"`
					}
					if json.Unmarshal([]byte(m[1]), &ar) == nil {
						st.AutoRevert = ar.RevertPR
					}
				}
				if r := lastRecheck([]string{c.Body}); r != nil {
					st.Recheck = r
				}
				if m := validationRe.FindStringSubmatch(c.Body); m != nil {
					st.Validations = append(st.Validations, ValidationComment{Result: json.RawMessage(m[1]), URL: c.HTMLURL, Created: c.CreatedAt.Format("2006-01-02 15:04:05Z07:00")})
				}
			}
		}
		st.Running = RunningPhase(pr.Number)
		out = append(out, st)
	}
	return out, nil
}
