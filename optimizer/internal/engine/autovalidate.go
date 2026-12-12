package engine

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/kube"
)

// Automatic post-change validation. All state lives in GitHub PR comments, so a restarted
// optimizer picks up where it left off:
//
//	<!-- finops-baseline {LoadResult} -->     on the optimize PR, measured at the "before" values
//	<!-- finops-validation {ValidationResult} --> on the PR whose change was measured
//	<!-- finops-autorevert {"revertPr":n} -->   on the optimize PR, after a failed validation
//
// k6 runs as a child process of the optimizer: no Kubernetes Job, so the ServiceAccount keeps
// read-only RBAC.

var (
	baselineRe   = regexp.MustCompile(`<!-- finops-baseline (\{.*?\}) -->`)
	autoRevertRe = regexp.MustCompile(`<!-- finops-autorevert (\{.*?\}) -->`)
	skipRe       = regexp.MustCompile(`<!-- finops-validation-skipped -->`)
)

// loadLock serialises load tests: two concurrent k6 runs would disturb each other's results.
var loadLock sync.Mutex

// running records which PR is being measured right now (shown in the dashboard).
var running sync.Map // int -> string ("baseline" | "validation")

func (e *Engine) autoOn(reg *config.Workload) bool {
	return e.Cfg.Validation.Auto.Enabled && reg != nil && reg.LoadTest != nil && e.GH.Configured()
}

// RunningPhase reports whether a baseline or validation run is in progress for a PR.
func RunningPhase(pr int) string {
	if v, ok := running.Load(pr); ok {
		return v.(string)
	}
	return ""
}

func (e *Engine) findDeployment(ctx context.Context, ns, name string) (*kube.Workload, error) {
	inv, err := e.Kube.Discover(ctx, map[string]bool{})
	if err != nil {
		return nil, err
	}
	for i := range inv.Deployments {
		if inv.Deployments[i].Namespace == ns && inv.Deployments[i].Name == name {
			return &inv.Deployments[i], nil
		}
	}
	return nil, fmt.Errorf("deployment %s/%s not found", ns, name)
}

// RunLoad runs the workload's k6 profile once and returns the compact summary, stamped with the
// live requests of the first container at the time of the run.
func (e *Engine) RunLoad(ctx context.Context, reg *config.Workload, label string) (LoadResult, error) {
	loadLock.Lock()
	defer loadLock.Unlock()
	var res LoadResult
	w, err := e.findDeployment(ctx, reg.Namespace, reg.Deployment)
	if err != nil {
		return res, err
	}
	if !w.RolloutComplete() {
		return res, fmt.Errorf("rollout of %s/%s in progress", reg.Namespace, reg.Deployment)
	}
	lt := *reg.LoadTest
	if lt.URL == "" {
		lt.URL = fmt.Sprintf("http://%s.%s.svc.cluster.local/", reg.Deployment, reg.Namespace)
	}
	if lt.RateRPS <= 0 {
		lt.RateRPS = 50
	}
	if lt.Duration == "" {
		lt.Duration = "60s"
	}
	if lt.Warmup == "" {
		lt.Warmup = "15s"
	}
	av := e.Cfg.Validation.Auto
	cmd := exec.CommandContext(ctx, av.K6Binary, "run", "--quiet", "--no-usage-report", av.Script)
	cmd.Env = append(os.Environ(),
		"TARGET="+lt.URL, fmt.Sprintf("RATE=%g", lt.RateRPS), "DURATION="+lt.Duration, "WARMUP="+lt.Warmup,
		"LABEL="+label, "HOME="+os.TempDir(), "K6_NO_USAGE_REPORT=true")
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return res, fmt.Errorf("k6: %v: %s", err, tail(errb.String(), 400))
	}
	sc := bufio.NewScanner(&out)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	found := false
	for sc.Scan() {
		if line := sc.Text(); strings.HasPrefix(line, "K6_RESULT ") {
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "K6_RESULT ")), &res); err != nil {
				return res, fmt.Errorf("k6 result: %w", err)
			}
			found = true
		}
	}
	if !found {
		return res, fmt.Errorf("k6 printed no K6_RESULT line: %s", tail(errb.String(), 400))
	}
	if len(w.Containers) > 0 {
		res.CPUReq = fmt.Sprintf("%dm", w.Containers[0].CPURequest)
		res.MemReq = fmt.Sprintf("%dMi", w.Containers[0].MemRequest>>20)
	}
	return res, nil
}

func tail(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) > n {
		return "…" + s[len(s)-n:]
	}
	return s
}

// startBaseline measures the "before" values right after an optimize PR is opened.
func (e *Engine) startBaseline(prNumber int, reg *config.Workload) {
	if !e.autoOn(reg) {
		return
	}
	go func() {
		running.Store(prNumber, "baseline")
		defer running.Delete(prNumber)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
		defer cancel()
		res, err := e.RunLoad(ctx, reg, "before")
		if err != nil {
			log.Printf("auto-validation: baseline for PR #%d failed: %v", prNumber, err)
			_ = e.GH.Comment(ctx, prNumber, fmt.Sprintf("⚠️ Baseline load test could not run: `%s`. This PR will not be validated automatically.\n\n<!-- finops-validation-skipped -->", err))
			return
		}
		j, _ := json.Marshal(res)
		body := fmt.Sprintf("## Baseline measured (before the change)\n\n`%s/%s` at %s / %s · %.0f rps for %s (warm-up excluded)\n\n"+
			"| Throughput | P50 / P95 / P99 | Error rate |\n|---|---|---|\n| %.1f rps | %.1f / %.1f / %.1f ms | %.3f%% |\n\n"+
			"After merge and sync, the optimizer will run the same profile and compare.\n\n<!-- finops-baseline %s -->",
			reg.Namespace, reg.Deployment, res.CPUReq, res.MemReq, res.RateRPS, res.Duration,
			res.Throughput, res.P50, res.P95, res.P99, res.ErrorRate*100, j)
		if err := e.GH.Comment(ctx, prNumber, body); err != nil {
			log.Printf("auto-validation: posting baseline on PR #%d: %v", prNumber, err)
		}
		log.Printf("auto-validation: baseline PR #%d: p95 %.1fms, %.1f rps", prNumber, res.P95, res.Throughput)
	}()
}

// RunAutoValidation polls merged optimizer PRs until ctx is done.
func (e *Engine) RunAutoValidation(ctx context.Context) {
	av := e.Cfg.Validation.Auto
	if !av.Enabled {
		return
	}
	log.Printf("auto-validation: on (every %s, autoRevert=%v)", av.Interval.Duration, av.AutoRevert)
	t := time.NewTicker(av.Interval.Duration)
	defer t.Stop()
	for {
		if err := e.autoPass(ctx); err != nil {
			log.Printf("auto-validation: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

type prComments struct {
	baseline   *LoadResult
	validated  bool
	skipped    bool
	autoRevert bool
}

func (e *Engine) readComments(ctx context.Context, n int) (prComments, error) {
	var pc prComments
	cs, err := e.GH.Comments(ctx, n)
	if err != nil {
		return pc, err
	}
	for _, c := range cs {
		if m := baselineRe.FindStringSubmatch(c.Body); m != nil {
			var lr LoadResult
			if json.Unmarshal([]byte(m[1]), &lr) == nil {
				pc.baseline = &lr
			}
		}
		pc.validated = pc.validated || validationRe.MatchString(c.Body)
		pc.skipped = pc.skipped || skipRe.MatchString(c.Body)
		pc.autoRevert = pc.autoRevert || autoRevertRe.MatchString(c.Body)
	}
	return pc, nil
}

func (e *Engine) autoPass(ctx context.Context) error {
	av := e.Cfg.Validation.Auto
	closed, err := e.GH.ListPRs(ctx, "closed")
	if err != nil {
		return err
	}
	open, err := e.GH.ListPRs(ctx, "open")
	if err != nil {
		return err
	}
	revertOf := map[int]int{} // optimize PR -> revert PR (any state)
	for _, pr := range append(open, closed...) {
		if m, ok := ParseMeta(pr.Body); ok && m.Kind == "revert" {
			revertOf[m.RevertOf] = pr.Number
		}
	}
	for _, pr := range closed {
		if pr.MergedAt == nil || e.Now().Sub(*pr.MergedAt) > av.Lookback.Duration {
			continue
		}
		meta, ok := ParseMeta(pr.Body)
		if !ok {
			continue
		}
		reg := e.Cfg.Find(meta.Namespace, meta.Deployment)
		if !e.autoOn(reg) || RunningPhase(pr.Number) != "" {
			continue
		}
		pc, err := e.readComments(ctx, pr.Number)
		if err != nil || pc.validated || pc.skipped {
			continue
		}
		// the reference is always the baseline measured before the optimize PR
		baseline := pc.baseline
		basePR := pr.Number
		if meta.Kind == "revert" {
			basePR = meta.RevertOf
			if bc, err := e.readComments(ctx, meta.RevertOf); err == nil {
				baseline = bc.baseline
			}
		}
		if baseline == nil {
			if RunningPhase(basePR) == "baseline" {
				continue // still measuring
			}
			_ = e.GH.Comment(ctx, pr.Number, fmt.Sprintf("ℹ️ No baseline was recorded for PR #%d (it was opened before automatic validation, or the baseline run failed), so this change is not validated automatically. Run `scripts/loadtest.ps1` manually.\n\n<!-- finops-validation-skipped -->", basePR))
			continue
		}
		w, err := e.findDeployment(ctx, meta.Namespace, meta.Deployment)
		if err != nil {
			continue
		}
		if applied, _ := appliedState(w, meta); !applied {
			continue // not synced yet, rollout running, or superseded
		}
		if e.Now().Sub(w.RSCreated.Time) < av.Settle.Duration {
			continue
		}
		e.validateApplied(ctx, pr, meta, reg, w, *baseline, basePR, revertOf[pr.Number], pc.autoRevert)
	}
	return nil
}

func (e *Engine) validateApplied(ctx context.Context, pr gitops.PR, meta *PRMeta, reg *config.Workload, w *kube.Workload, baseline LoadResult, basePR, existingRevert int, autoReverted bool) {
	running.Store(pr.Number, "validation")
	defer running.Delete(pr.Number)
	log.Printf("auto-validation: measuring PR #%d (%s) on %s/%s", pr.Number, meta.Kind, meta.Namespace, meta.Deployment)
	after, err := e.RunLoad(ctx, reg, "after")
	if err != nil {
		log.Printf("auto-validation: PR #%d run failed (will retry): %v", pr.Number, err)
		return
	}
	container := ""
	for name := range meta.Containers {
		container = name
	}
	r := Compare(ctx, e.Prom, e.Cfg.Validation, meta.Namespace, meta.Deployment, w.CurrentRS, container, baseline, after)
	confirm := ""
	if d := e.Cfg.Validation.Auto.ConfirmDelay.Duration; !r.Passed && d > 0 {
		// One bad run is not enough to call a change failed (or to open a revert PR): measure again.
		first := after
		log.Printf("auto-validation: PR #%d first run failed (p95 %.1f ms); confirming in %s", pr.Number, first.P95, d)
		select {
		case <-ctx.Done():
			return
		case <-time.After(d):
		}
		second, err := e.RunLoad(ctx, reg, "after-confirm")
		if err != nil {
			log.Printf("auto-validation: PR #%d confirmation run failed (will retry): %v", pr.Number, err)
			return
		}
		r = Compare(ctx, e.Prom, e.Cfg.Validation, meta.Namespace, meta.Deployment, w.CurrentRS, container, baseline, second)
		verdict := "confirmed the failure"
		if r.Passed {
			verdict = "passed, so the first run is treated as a transient"
		}
		confirm = fmt.Sprintf("First run failed (P95 %.1f ms, errors %.3f%%); a second run %s later %s. The table shows the second run. ",
			first.P95, first.ErrorRate*100, d, verdict)
	}
	r.PR = pr.Number
	if meta.Kind == "revert" {
		r.Note = fmt.Sprintf("Revert check: compared with the baseline measured before PR #%d at the values this revert restores. "+
			"Single-machine k3d results are noisy and do not prove safety for all production conditions.", basePR)
	}
	r.Note = confirm + r.Note
	md := "_Automatic validation by finops-optimizer (k6 run from the optimizer pod)._\n\n" + r.Markdown()
	if err := e.GH.Comment(ctx, pr.Number, md); err != nil {
		log.Printf("auto-validation: posting result on PR #%d: %v", pr.Number, err)
		return
	}
	log.Printf("auto-validation: PR #%d %s (p95 %.1f → %.1f ms)", pr.Number, map[bool]string{true: "passed", false: "FAILED"}[r.Passed], baseline.P95, after.P95)

	if r.Passed || meta.Kind != "optimize" || !e.Cfg.Validation.Auto.AutoRevert || autoReverted || existingRevert != 0 {
		return
	}
	failed := []string{}
	for _, c := range r.Criteria {
		if !c.Passed {
			failed = append(failed, c.Name)
		}
	}
	res, err := e.Revert(ctx, pr.Number, "automatic: post-change validation failed ("+strings.Join(failed, ", ")+")")
	if err != nil {
		_ = e.GH.Comment(ctx, pr.Number, fmt.Sprintf("⚠️ Validation failed, but the revert PR could not be opened automatically: `%s`. Use the dashboard's Revert button.\n\n<!-- finops-autorevert {\"error\":true} -->", err))
		return
	}
	_ = e.GH.Comment(ctx, pr.Number, fmt.Sprintf("↩️ Validation failed (%s). Opened revert PR #%d to restore the previous requests. **Merging it is a human decision** — there is no auto-merge.\n\n<!-- finops-autorevert {\"revertPr\":%d} -->",
		strings.Join(failed, ", "), res.PR.Number, res.PR.Number))
	log.Printf("auto-validation: opened revert PR #%d for #%d", res.PR.Number, pr.Number)
}

// appliedState reports whether the live Deployment carries the PR's "after" values and has
// finished rolling out.
func appliedState(w *kube.Workload, meta *PRMeta) (bool, string) {
	if w == nil {
		return false, "deployment not found"
	}
	for name, ch := range meta.Containers {
		c := w.Container(name)
		if c == nil || c.CPURequest != ch.After.CPUMilli || c.MemRequest != ch.After.MemBytes {
			return false, "live requests differ from PR (superseded or not yet synced)"
		}
	}
	if !w.RolloutComplete() {
		return false, "rollout in progress"
	}
	return true, "live requests match PR and rollout complete"
}
