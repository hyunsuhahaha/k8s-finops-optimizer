package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"regexp"
	"strings"
	"time"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
)

// Open-PR recheck. A PR is opened from one analysis; until a human merges it the workload keeps
// running and the evidence can change (a traffic peak, an OOMKill, someone editing the values in
// main). The optimizer re-analyses every open optimize PR and comments when the PR's values are
// no longer supported. It never closes, edits or merges the PR: that stays a human decision.
//
//	<!-- finops-recheck {RecheckResult} -->  on the PR, one comment per state change (ok <-> stale)

var recheckRe = regexp.MustCompile(`<!-- finops-recheck (\{.*?\}) -->`)

type RecheckResult struct {
	State   string    `json:"state"` // "ok" | "stale" | "unknown" (not enough data to judge)
	Reasons []string  `json:"reasons,omitempty"`
	At      time.Time `json:"at"`              // when these reasons were computed
	Since   time.Time `json:"since,omitempty"` // when the PR first became stale (kept across in-place updates)
	Window  string    `json:"window,omitempty"`
}

// Safety checks that say something about the PR's change itself. The others either judge the
// optimizer's *new* proposal (QoS, LimitRange, Request ≤ limit), fail because this PR is open
// ("No open optimizer PR"), or only mean "not enough data yet" (window, coverage).
var recheckChecks = map[string]bool{
	"Supported workload": true, "Registered for GitOps": true, "Not managed by HPA/VPA": true,
	"Stable replicas": true, "No OOMKill observed": true, "No restarts in window": true,
	"CPU throttling": true, "Git matches live state": true,
}

// Recheck re-analyses the workload of an open optimize PR and judges whether its "after"
// values still follow the policy.
func (e *Engine) Recheck(ctx context.Context, meta *PRMeta) (RecheckResult, error) {
	r := RecheckResult{At: e.Now().UTC()}
	a, err := e.AnalyzeOne(ctx, meta.Namespace, meta.Deployment)
	if err != nil {
		return r, err
	}
	if len(a.Errors) > 0 {
		return r, fmt.Errorf("analysis incomplete: %s", strings.Join(a.Errors, "; "))
	}
	r.Window = fmt.Sprintf("%s → %s", a.WindowStart.UTC().Format("15:04Z"), a.WindowEnd.UTC().Format("15:04Z"))
	unknown := false
	for _, c := range a.Safety.Checks {
		if c.Passed {
			continue
		}
		switch {
		case c.Name == "Observation window" || c.Name == "Data coverage":
			unknown = true
		case c.Name == "CPU throttling" && strings.Contains(c.Detail, "unavailable"):
			// unknown throttling withholds new CPU cuts but is not evidence against this PR
		case recheckChecks[c.Name]:
			r.Reasons = append(r.Reasons, fmt.Sprintf("Safety check failed now: %s — %s", c.Name, c.Detail))
		}
	}
	for name, ch := range meta.Containers {
		var ca *ContainerAnalysis
		for i := range a.Containers {
			if a.Containers[i].Name == name {
				ca = &a.Containers[i]
			}
		}
		if ca == nil {
			r.Reasons = append(r.Reasons, fmt.Sprintf("Container %s no longer exists", name))
			continue
		}
		if ca.GitRequests != nil && *ca.GitRequests != ch.Before {
			r.Reasons = append(r.Reasons, fmt.Sprintf("%s: main changed since this PR (main has %s / %s, the PR was made from %s / %s)", name,
				gitops.FormatCPU(ca.GitRequests.CPUMilli), gitops.FormatMem(ca.GitRequests.MemBytes),
				gitops.FormatCPU(ch.Before.CPUMilli), gitops.FormatMem(ch.Before.MemBytes)))
		}
		if unknown {
			continue // usage stats from a short window are not a verdict either way
		}
		if ch.After.CPUMilli < ch.Before.CPUMilli && ca.Rec.CPU.Target > ch.After.CPUMilli {
			r.Reasons = append(r.Reasons, fmt.Sprintf("%s CPU: policy target is now %s (P95 %.0fm × %.2g); this PR sets %s", name,
				gitops.FormatCPU(ca.Rec.CPU.Target), ca.Stats.CPUP95Milli, e.Cfg.Policy.CPUHeadroom, gitops.FormatCPU(ch.After.CPUMilli)))
		}
		if ch.After.MemBytes < ch.Before.MemBytes && ca.Rec.Memory.Target > ch.After.MemBytes {
			r.Reasons = append(r.Reasons, fmt.Sprintf("%s memory: policy target is now %s (max %.0fMi × %.2g); this PR sets %s", name,
				gitops.FormatMem(ca.Rec.Memory.Target), ca.Stats.MemMaxBytes/(1<<20), e.Cfg.Policy.MemHeadroom, gitops.FormatMem(ch.After.MemBytes)))
		}
	}
	switch {
	case len(r.Reasons) > 0:
		r.State = "stale"
	case unknown:
		r.State = "unknown"
	default:
		r.State = "ok"
	}
	return r, nil
}

func lastRecheck(bodies []string) *RecheckResult {
	var last *RecheckResult
	for _, b := range bodies {
		if m := recheckRe.FindStringSubmatch(b); m != nil {
			var r RecheckResult
			if json.Unmarshal([]byte(m[1]), &r) == nil {
				last = &r
			}
		}
	}
	return last
}

func recheckComment(r RecheckResult, prev *RecheckResult) string {
	j, _ := json.Marshal(r)
	var b strings.Builder
	if r.State == "stale" {
		b.WriteString("## ⚠️ Evidence changed — do not merge as is\n\n")
		fmt.Fprintf(&b, "Re-analysis (window %s) no longer supports this PR:\n\n", r.Window)
		if !r.Since.IsZero() && r.At.Sub(r.Since) > time.Second {
			fmt.Fprintf(&b, "_Flagged since %s, updated %s with the latest numbers._\n\n", r.Since.Format("15:04Z"), r.At.Format("15:04Z"))
		}
		for _, s := range r.Reasons {
			fmt.Fprintf(&b, "- %s\n", s)
		}
		b.WriteString("\nThe window includes any k6 runs (the automatic baseline too): if that load is realistic, the reduction is too deep. " +
			"The optimizer does not close or edit PRs; close this one, or keep it open and it is rechecked as new data arrives.\n")
	} else {
		b.WriteString("## ✅ Evidence supports this PR again\n\n")
		fmt.Fprintf(&b, "Re-analysis (window %s): the PR's values follow the policy and the safety checks pass.", r.Window)
		if prev != nil && len(prev.Reasons) > 0 {
			fmt.Fprintf(&b, " Earlier concern: %s.", prev.Reasons[0])
		}
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "\n<!-- finops-recheck %s -->", j)
	return b.String()
}

// recheckPass rechecks every open optimize PR and comments on state changes only.
func (e *Engine) recheckPass(ctx context.Context) error {
	open, err := e.GH.ListPRs(ctx, "open")
	if err != nil {
		return err
	}
	for _, pr := range open {
		meta, ok := ParseMeta(pr.Body)
		if !ok || meta.Kind != "optimize" || RunningPhase(pr.Number) != "" {
			continue // a k6 run in progress would show up as a usage spike mid-measurement
		}
		r, err := e.Recheck(ctx, meta)
		if err != nil {
			log.Printf("recheck: PR #%d: %v", pr.Number, err)
			continue
		}
		cs, err := e.GH.Comments(ctx, pr.Number)
		if err != nil {
			continue
		}
		var prev *RecheckResult
		var prevID int64
		for _, c := range cs {
			if p := lastRecheck([]string{c.Body}); p != nil {
				prev, prevID = p, c.ID
			}
		}
		prevState := "ok"
		if prev != nil {
			prevState = prev.State
		}
		if r.State == "stale" {
			r.Since = r.At
			if prev != nil && prev.State == "stale" {
				r.Since = prev.Since
				if r.Since.IsZero() {
					r.Since = prev.At
				}
			}
		}
		// Still stale but for different numbers/reasons: rewrite the existing warning in place, so the
		// PR shows the current evidence without a new notification on every poll.
		if r.State == "stale" && prevState == "stale" && prevID != 0 && strings.Join(r.Reasons, "\n") != strings.Join(prev.Reasons, "\n") {
			if err := e.GH.EditComment(ctx, prevID, recheckComment(r, prev)); err != nil {
				log.Printf("recheck: updating comment on PR #%d: %v", pr.Number, err)
			} else {
				log.Printf("recheck: PR #%d still stale, comment updated (%s)", pr.Number, strings.Join(r.Reasons, "; "))
			}
			continue
		}
		// new comments only on ok <-> stale transitions (a fresh PR counts as ok); "unknown" changes nothing
		if r.State == "unknown" || r.State == prevState || (r.State == "ok" && prev == nil) {
			continue
		}
		if err := e.GH.Comment(ctx, pr.Number, recheckComment(r, prev)); err != nil {
			log.Printf("recheck: commenting on PR #%d: %v", pr.Number, err)
			continue
		}
		log.Printf("recheck: PR #%d %s → %s (%s)", pr.Number, prevState, r.State, strings.Join(r.Reasons, "; "))
	}
	return nil
}

// RunRecheck rechecks open PRs until ctx is done.
func (e *Engine) RunRecheck(ctx context.Context) {
	rc := e.Cfg.Recheck
	if !rc.Enabled || e.GH == nil || !e.GH.Configured() {
		return
	}
	log.Printf("recheck: on (every %s)", rc.Interval.Duration)
	t := time.NewTicker(rc.Interval.Duration)
	defer t.Stop()
	for {
		if err := e.recheckPass(ctx); err != nil {
			log.Printf("recheck: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
