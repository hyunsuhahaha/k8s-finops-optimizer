// Package safety decides whether a reduction may be proposed. It is pure: callers gather Facts
// from Kubernetes, Prometheus, Git and GitHub; Evaluate only applies the policy.
package safety

import (
	"fmt"
	"time"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
)

type Facts struct {
	Registered          bool // explicitly registered in config (GitOps paths known)
	Kind                string
	SystemNamespace     bool
	RevisionAge         time.Duration
	ReplicasStable      bool // no spec.replicas change in window and all replicas ready
	ReplicaNote         string
	HPA, VPA            bool
	Coverage            float64
	OOMKilledObserved   bool
	RestartsInWindow    float64
	ThrottleRatio       float64 // NaN when unknown
	ThrottleKnown       bool
	QoSBefore           string
	QoSAfter            string
	LimitRangeViolation string // empty if none
	QuotaViolation      string
	GitChecked          bool
	GitDrift            string // empty if Git == live
	OpenPR              int    // 0 if none
	RequestAboveLimit   bool
	ReducesCPU          bool
	ReducesMemory       bool
}

type Check struct {
	Name   string `json:"name"`
	Passed bool   `json:"passed"`
	Blocks string `json:"blocks,omitempty"` // "all", "cpu", "memory" when failed
	Detail string `json:"detail"`
}

type Verdict struct {
	Checks      []Check  `json:"checks"`
	AllowCPU    bool     `json:"allowCpu"`
	AllowMemory bool     `json:"allowMemory"`
	Allowed     bool     `json:"allowed"` // at least one resource may be reduced
	Reasons     []string `json:"reasons"`
}

func Evaluate(f Facts, p config.Policy) Verdict {
	var cs []Check
	add := func(name string, ok bool, blocks, detail string) {
		c := Check{Name: name, Passed: ok, Detail: detail}
		if !ok {
			c.Blocks = blocks
		}
		cs = append(cs, c)
	}

	add("Supported workload", f.Kind == "Deployment" && !f.SystemNamespace, "all",
		fmt.Sprintf("kind=%s; only stateless Deployments outside system namespaces are changed in MVP", f.Kind))
	add("Registered for GitOps", f.Registered, "all", "values file and resource paths must be registered explicitly")
	add("Not managed by HPA/VPA", !f.HPA && !f.VPA, "all",
		fmt.Sprintf("hpa=%v vpa=%v; HPA utilization = usage/request, so lowering requests raises utilization and replicas", f.HPA, f.VPA))
	add("Observation window", f.RevisionAge >= p.MinObservation.Duration, "all",
		fmt.Sprintf("current revision observed for %s (min %s)", f.RevisionAge.Truncate(time.Second), p.MinObservation.Duration))
	add("Data coverage", f.Coverage >= p.MinCoverage, "all",
		fmt.Sprintf("%.0f%% of expected samples (min %.0f%%); missing data is never treated as 0", f.Coverage*100, p.MinCoverage*100))
	add("Stable replicas", f.ReplicasStable, "all", f.ReplicaNote)
	add("No OOMKill observed", !f.OOMKilledObserved, "memory",
		"kube-state-metrics exposes only the last terminated reason; absence is not proof that no OOM happened")
	add("No restarts in window", f.RestartsInWindow == 0, "all", fmt.Sprintf("%.0f restarts", f.RestartsInWindow))
	if f.ThrottleKnown {
		add("CPU throttling", f.ThrottleRatio <= p.MaxThrottleRatio, "cpu",
			fmt.Sprintf("%.1f%% of CFS periods throttled (max %.0f%%)", f.ThrottleRatio*100, p.MaxThrottleRatio*100))
	} else {
		add("CPU throttling", false, "cpu", "throttling metrics unavailable (no CPU limit or no data); CPU reduction withheld")
	}
	add("QoS class unchanged", f.QoSBefore == f.QoSAfter, "all", fmt.Sprintf("%s → %s", f.QoSBefore, f.QoSAfter))
	add("LimitRange", f.LimitRangeViolation == "", "all", orOK(f.LimitRangeViolation))
	add("ResourceQuota", f.QuotaViolation == "", "all", orOK(f.QuotaViolation))
	add("Request ≤ limit", !f.RequestAboveLimit, "all", "proposed request must not exceed the existing limit")
	if f.GitChecked {
		add("Git matches live state", f.GitDrift == "", "all", orOK(f.GitDrift))
	} else {
		add("Git matches live state", false, "all", "Git values not checked")
	}
	add("No open optimizer PR", f.OpenPR == 0, "all", prDetail(f.OpenPR))

	v := Verdict{Checks: cs, AllowCPU: f.ReducesCPU, AllowMemory: f.ReducesMemory}
	for _, c := range cs {
		if c.Passed {
			continue
		}
		v.Reasons = append(v.Reasons, c.Name+": "+c.Detail)
		switch c.Blocks {
		case "cpu":
			v.AllowCPU = false
		case "memory":
			v.AllowMemory = false
		default:
			v.AllowCPU, v.AllowMemory = false, false
		}
	}
	v.Allowed = v.AllowCPU || v.AllowMemory
	return v
}

// QoS computes the pod QoS class for single-pod requests/limits (all containers).
func QoS(reqCPU, reqMem, limCPU, limMem []int64) string {
	guaranteed, any := true, false
	for i := range reqCPU {
		if reqCPU[i] > 0 || reqMem[i] > 0 || limCPU[i] > 0 || limMem[i] > 0 {
			any = true
		}
		if limCPU[i] == 0 || limMem[i] == 0 || reqCPU[i] != limCPU[i] || reqMem[i] != limMem[i] {
			guaranteed = false
		}
	}
	switch {
	case !any:
		return "BestEffort"
	case guaranteed:
		return "Guaranteed"
	default:
		return "Burstable"
	}
}

func orOK(s string) string {
	if s == "" {
		return "ok"
	}
	return s
}

func prDetail(n int) string {
	if n == 0 {
		return "none"
	}
	return fmt.Sprintf("PR #%d is open for this workload", n)
}
