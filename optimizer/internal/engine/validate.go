package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/metrics"
)

// LoadResult is the compact summary written by loadtest/k6/script.js handleSummary.
type LoadResult struct {
	Label      string    `json:"label"`
	Target     string    `json:"target"`
	RateRPS    float64   `json:"rateRps"`
	Duration   string    `json:"duration"`
	Start      time.Time `json:"start"`
	End        time.Time `json:"end"`
	Throughput float64   `json:"throughputRps"`
	P50        float64   `json:"p50Ms"`
	P95        float64   `json:"p95Ms"`
	P99        float64   `json:"p99Ms"`
	ErrorRate  float64   `json:"errorRate"`
	Requests   float64   `json:"requests"`
	Dropped    float64   `json:"droppedIterations"`
	CPUReq     string    `json:"cpuRequest"`
	MemReq     string    `json:"memRequest"`
}

type Criterion struct {
	Name   string `json:"name"`
	Passed bool   `json:"passed"`
	Detail string `json:"detail"`
}

type ValidationResult struct {
	Workload string      `json:"workload"`
	PR       int         `json:"pr"`
	Before   LoadResult  `json:"before"`
	After    LoadResult  `json:"after"`
	Criteria []Criterion `json:"criteria"`
	Passed   bool        `json:"passed"`
	Note     string      `json:"note"`
}

// Compare applies the pre-declared thresholds plus cluster-side signals during the "after" run.
func Compare(ctx context.Context, prom *metrics.Client, v config.Validation, ns, deploy, rs, container string, before, after LoadResult) ValidationResult {
	r := ValidationResult{Workload: ns + "/" + deploy, Before: before, After: after,
		Note: "Single-machine k3d results are noisy and do not prove safety for all production conditions."}
	add := func(n string, ok bool, d string) { r.Criteria = append(r.Criteria, Criterion{n, ok, d}) }

	tr := after.Throughput / math.Max(after.RateRPS, 1e-9)
	add("Throughput", tr >= v.MinThroughputRatio, fmt.Sprintf("%.1f rps of %.0f target (min %.0f%%)", after.Throughput, after.RateRPS, v.MinThroughputRatio*100))
	add("P95 latency vs before", after.P95 <= before.P95*v.MaxP95IncreaseRatio, fmt.Sprintf("%.1fms vs %.1fms (max ×%.2f)", after.P95, before.P95, v.MaxP95IncreaseRatio))
	add("P95 latency SLO", after.P95 <= v.MaxP95Ms, fmt.Sprintf("%.1fms (SLO %.0fms)", after.P95, v.MaxP95Ms))
	add("Error rate", after.ErrorRate <= v.MaxErrorRate, fmt.Sprintf("%.3f%% (max %.2f%%)", after.ErrorRate*100, v.MaxErrorRate*100))

	win := after.End.Sub(after.Start) + time.Minute
	if prom != nil && rs != "" {
		at := after.End.Add(30 * time.Second)
		q := func(s string) (float64, bool) {
			v, ok, err := prom.ScalarAt(ctx, s, at)
			return v, ok && err == nil
		}
		restarts, ok := q(metrics.RestartQuery(ns, rs, container, win))
		add("No pod restarts", ok && restarts == 0, fmt.Sprintf("%.0f restarts during run (known=%v)", restarts, ok))
		oom, ok2 := q(metrics.OOMQuery(ns, rs, container, win))
		add("No OOMKill", !(ok2 && oom > 0), "last terminated reason OOMKilled not observed (absence is not proof)")
		th, ok3 := q(metrics.ThrottleQuery(ns, rs, container, win))
		add("CPU throttling (informational)", true, fmt.Sprintf("%.1f%% periods throttled (known=%v)", th*100, ok3))
	}
	r.Passed = true
	for _, c := range r.Criteria {
		r.Passed = r.Passed && c.Passed
	}
	return r
}

func (r ValidationResult) Markdown() string {
	var b strings.Builder
	status := "✅ Validation passed"
	if !r.Passed {
		status = "❌ Validation failed — consider a revert PR"
	}
	fmt.Fprintf(&b, "## %s\n\n`%s` · same k6 profile before/after (%.0f rps for %s, warm-up excluded)\n\n", status, r.Workload, r.After.RateRPS, r.After.Duration)
	b.WriteString("| Metric | Before | After |\n|---|---|---|\n")
	fmt.Fprintf(&b, "| Requests (cpu / mem) | %s / %s | %s / %s |\n", r.Before.CPUReq, r.Before.MemReq, r.After.CPUReq, r.After.MemReq)
	fmt.Fprintf(&b, "| Throughput | %.1f rps | %.1f rps |\n", r.Before.Throughput, r.After.Throughput)
	fmt.Fprintf(&b, "| P50 / P95 / P99 | %.1f / %.1f / %.1f ms | %.1f / %.1f / %.1f ms |\n", r.Before.P50, r.Before.P95, r.Before.P99, r.After.P50, r.After.P95, r.After.P99)
	fmt.Fprintf(&b, "| Error rate | %.3f%% | %.3f%% |\n\n", r.Before.ErrorRate*100, r.After.ErrorRate*100)
	for _, c := range r.Criteria {
		m := "✅"
		if !c.Passed {
			m = "❌"
		}
		fmt.Fprintf(&b, "- %s %s — %s\n", m, c.Name, c.Detail)
	}
	fmt.Fprintf(&b, "\n_%s_\n", r.Note)
	j, _ := json.Marshal(r)
	fmt.Fprintf(&b, "\n<!-- finops-validation %s -->\n", j)
	return b.String()
}
