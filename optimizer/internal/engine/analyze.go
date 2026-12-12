// Package engine combines discovery, metrics, recommendation, safety and GitOps state.
// Nothing here is cached across requests: every call re-reads the source systems.
package engine

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/kube"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/metrics"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/recommend"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/safety"
)

type Engine struct {
	Cfg  *config.Config
	Kube *kube.Client
	Prom *metrics.Client
	GH   *gitops.GitHub
	Now  func() time.Time
}

type ContainerAnalysis struct {
	Name          string           `json:"name"`
	ValuesPath    string           `json:"valuesPath,omitempty"`
	Stats         recommend.Stats  `json:"stats"`
	Rec           recommend.Result `json:"recommendation"`
	ProposedCPU   int64            `json:"proposedCpuMilli"` // after safety: what a PR would set
	ProposedMem   int64            `json:"proposedMemBytes"`
	ThrottleRatio *float64         `json:"throttleRatio"`
	OOMObserved   bool             `json:"oomObserved"`
	Restarts      *float64         `json:"restartsInWindow"`
	GitRequests   *gitops.Requests `json:"gitRequests,omitempty"`
}

type Analysis struct {
	Workload    kube.Workload       `json:"workload"`
	Managed     bool                `json:"managed"`
	ArgoApp     string              `json:"argoApp,omitempty"`
	DemoMode    bool                `json:"demoMode"`
	WindowStart time.Time           `json:"windowStart"`
	WindowEnd   time.Time           `json:"windowEnd"`
	Containers  []ContainerAnalysis `json:"containers"`
	Safety      safety.Verdict      `json:"safety"`
	Status      recommend.Status    `json:"status"`
	GitRevision string              `json:"gitRevision,omitempty"`
	OpenPR      *gitops.PR          `json:"openPr,omitempty"`
	// request allocation that this change would release, summed over replicas (not money)
	ReleaseCPUMilli int64    `json:"releaseCpuMilli"`
	ReleaseMemBytes int64    `json:"releaseMemBytes"`
	// what the policy target would release ignoring the 25% step and safety (upper bound, informative)
	PotentialCPUMilli int64  `json:"potentialCpuMilli"`
	PotentialMemBytes int64  `json:"potentialMemBytes"`
	Errors            []string `json:"errors,omitempty"`
}

func (e *Engine) excluded() map[string]bool {
	m := map[string]bool{}
	for _, ns := range e.Cfg.ExcludeNamespaces {
		m[ns] = true
	}
	return m
}

// gitState is fetched once per request and shared across workloads.
type gitState struct {
	sha     string
	openPRs []gitops.PR
	err     error
}

func (e *Engine) loadGit(ctx context.Context) gitState {
	if e.GH == nil || !e.GH.Configured() {
		return gitState{err: fmt.Errorf("GitHub not configured")}
	}
	sha, err := e.GH.HeadSHA(ctx)
	if err != nil {
		return gitState{err: err}
	}
	prs, err := e.GH.ListPRs(ctx, "open")
	return gitState{sha: sha, openPRs: prs, err: err}
}

func BranchPrefix(ns, name string) string { return fmt.Sprintf("optimizer/%s-%s-", ns, name) }

func (e *Engine) AnalyzeAll(ctx context.Context) ([]Analysis, *kube.Inventory, error) {
	inv, err := e.Kube.Discover(ctx, e.excluded())
	if err != nil {
		return nil, nil, err
	}
	gs := e.loadGit(ctx)
	out := make([]Analysis, 0, len(inv.Deployments))
	for _, w := range inv.Deployments {
		out = append(out, e.analyze(ctx, w, gs, false))
	}
	return out, inv, nil
}

func (e *Engine) AnalyzeOne(ctx context.Context, ns, name string) (*Analysis, error) {
	inv, err := e.Kube.Discover(ctx, e.excluded())
	if err != nil {
		return nil, err
	}
	for _, w := range append(inv.Deployments, inv.Excluded...) {
		if w.Namespace == ns && w.Name == name && w.Kind == "Deployment" {
			a := e.analyze(ctx, w, e.loadGit(ctx), e.excluded()[ns])
			return &a, nil
		}
	}
	return nil, fmt.Errorf("deployment %s/%s not found", ns, name)
}

func (e *Engine) analyze(ctx context.Context, w kube.Workload, gs gitState, systemNS bool) Analysis {
	p := e.Cfg.Policy
	now := e.Now()
	a := Analysis{Workload: w, DemoMode: e.Cfg.DemoMode, WindowEnd: now}
	reg := e.Cfg.Find(w.Namespace, w.Name)
	a.Managed = reg != nil
	if reg != nil {
		a.ArgoApp = reg.ArgoApp
	}

	// Only the current revision is used: the window starts at the later of (now - window) and the
	// creation of the current ReplicaSet.
	start := now.Add(-p.ObservationWindow.Duration)
	if w.RSCreated.Time.After(start) {
		start = w.RSCreated.Time
	}
	a.WindowStart = start
	win := now.Sub(start)
	if win < p.Step.Duration {
		win = p.Step.Duration
	}
	steps := int(win / p.Step.Duration)

	f := safety.Facts{Registered: a.Managed, Kind: w.Kind, SystemNamespace: systemNS, RevisionAge: now.Sub(w.RSCreated.Time),
		HPA: w.HPA, VPA: w.VPA, ThrottleKnown: true, QoSBefore: w.QoS}
	if f.QoSBefore == "" {
		f.QoSBefore = "Unknown"
	}
	f.Coverage = 1
	f.ReplicasStable = w.ReadyReplicas == w.Replicas && w.RolloutComplete()
	f.ReplicaNote = fmt.Sprintf("%d/%d ready", w.ReadyReplicas, w.Replicas)
	if ch, ok, err := e.Prom.Scalar(ctx, metrics.ReplicaChangesQuery(w.Namespace, w.Name, win)); err != nil {
		a.Errors = append(a.Errors, err.Error())
	} else if ok && ch > 0 {
		f.ReplicasStable = false
		f.ReplicaNote += fmt.Sprintf("; spec.replicas changed %.0f times in window", ch)
	}

	var reqCPU, reqMem, limCPU, limMem, newCPU, newMem []int64
	if w.CurrentRS == "" {
		a.Errors = append(a.Errors, "current ReplicaSet not found")
	}
	for _, c := range w.Containers {
		ca := ContainerAnalysis{Name: c.Name}
		if reg != nil {
			ca.ValuesPath = reg.Containers[c.Name]
		}
		cpuS, err1 := e.Prom.Range(ctx, metrics.CPUQuery(w.Namespace, w.CurrentRS, c.Name, p.RateWindow.Duration), start, now, p.Step.Duration)
		memS, err2 := e.Prom.Range(ctx, metrics.MemQuery(w.Namespace, w.CurrentRS, c.Name), start, now, p.Step.Duration)
		if err1 != nil || err2 != nil {
			a.Errors = append(a.Errors, fmt.Sprintf("metrics %s: %v %v", c.Name, err1, err2))
		}
		expected := int(w.Replicas) * steps
		ca.Stats = recommend.ComputeStats(metrics.Values(cpuS, 1), metrics.Values(memS, 1), expected, p.CPUPercentile)
		ca.Rec = recommend.Recommend(recommend.Input{CPURequestMilli: c.CPURequest, MemRequestBytes: c.MemRequest,
			CPULimitMilli: c.CPULimit, MemLimitBytes: c.MemLimit, Stats: ca.Stats}, p)
		f.Coverage = math.Min(f.Coverage, ca.Stats.Coverage)

		if c.CPULimit > 0 {
			if v, ok, err := e.Prom.Scalar(ctx, metrics.ThrottleQuery(w.Namespace, w.CurrentRS, c.Name, win)); err == nil && ok {
				ca.ThrottleRatio = &v
				f.ThrottleRatio = math.Max(f.ThrottleRatio, v)
			} else {
				f.ThrottleKnown = false
			}
		} else {
			f.ThrottleKnown = false
		}
		if v, ok, err := e.Prom.Scalar(ctx, metrics.OOMQuery(w.Namespace, w.CurrentRS, c.Name, win)); err == nil && ok && v > 0 {
			ca.OOMObserved = true
		}
		if c.LastTerminated == "OOMKilled" {
			ca.OOMObserved = true
		}
		f.OOMKilledObserved = f.OOMKilledObserved || ca.OOMObserved
		if v, ok, err := e.Prom.Scalar(ctx, metrics.RestartQuery(w.Namespace, w.CurrentRS, c.Name, win)); err == nil && ok {
			r := math.Round(v)
			ca.Restarts = &r
			f.RestartsInWindow += r
		}
		if ca.Rec.CPU.Applied < c.CPURequest {
			f.ReducesCPU = true
		}
		if ca.Rec.Memory.Applied < c.MemRequest {
			f.ReducesMemory = true
		}
		if (c.CPULimit > 0 && ca.Rec.CPU.Applied > c.CPULimit) || (c.MemLimit > 0 && ca.Rec.Memory.Applied > c.MemLimit) {
			f.RequestAboveLimit = true
		}
		if ca.Rec.Status == recommend.Insufficient {
			f.Coverage = math.Min(f.Coverage, ca.Stats.Coverage)
		}
		reqCPU, reqMem = append(reqCPU, c.CPURequest), append(reqMem, c.MemRequest)
		limCPU, limMem = append(limCPU, c.CPULimit), append(limMem, c.MemLimit)
		newCPU, newMem = append(newCPU, ca.Rec.CPU.Applied), append(newMem, ca.Rec.Memory.Applied)
		if lr, err := e.Kube.LimitRangeCheck(ctx, w.Namespace, ca.Rec.CPU.Applied, ca.Rec.Memory.Applied, c.CPULimit, c.MemLimit); err == nil && lr != "" {
			f.LimitRangeViolation = lr
		}
		a.Containers = append(a.Containers, ca)
	}
	f.QoSAfter = safety.QoS(newCPU, newMem, limCPU, limMem)
	if f.QoSBefore == "Unknown" {
		f.QoSBefore = safety.QoS(reqCPU, reqMem, limCPU, limMem)
	}
	if q, err := e.Kube.QuotaCheck(ctx, w.Namespace); err == nil {
		f.QuotaViolation = q
	}

	// Git facts
	if reg != nil {
		if gs.err != nil {
			a.Errors = append(a.Errors, "git: "+gs.err.Error())
		} else {
			a.GitRevision = gs.sha
			for i := range gs.openPRs {
				if strings.HasPrefix(gs.openPRs[i].Head.Ref, BranchPrefix(w.Namespace, w.Name)) {
					a.OpenPR = &gs.openPRs[i]
					f.OpenPR = gs.openPRs[i].Number
				}
			}
			if file, err := e.GH.GetFile(ctx, reg.ValuesFile, gs.sha); err != nil {
				a.Errors = append(a.Errors, "git values: "+err.Error())
			} else {
				f.GitChecked = true
				var drift []string
				for i := range a.Containers {
					ca := &a.Containers[i]
					path := reg.Containers[ca.Name]
					if path == "" {
						drift = append(drift, fmt.Sprintf("container %s has no registered values path", ca.Name))
						continue
					}
					gr, err := gitops.ReadRequests(file.Content, path)
					if err != nil {
						drift = append(drift, err.Error())
						continue
					}
					ca.GitRequests = &gr
					live := w.Container(ca.Name)
					if gr.CPUMilli != live.CPURequest || gr.MemBytes != live.MemRequest {
						drift = append(drift, fmt.Sprintf("%s: git cpu=%dm mem=%dMi, live cpu=%dm mem=%dMi", ca.Name,
							gr.CPUMilli, gr.MemBytes>>20, live.CPURequest, live.MemRequest>>20))
					}
				}
				f.GitDrift = strings.Join(drift, "; ")
			}
		}
	}

	a.Safety = safety.Evaluate(f, p)
	a.Status = worstStatus(a.Containers)
	for i := range a.Containers {
		ca := &a.Containers[i]
		ca.ProposedCPU, ca.ProposedMem = ca.Rec.CPU.Current, ca.Rec.Memory.Current
		if a.Safety.AllowCPU {
			ca.ProposedCPU = ca.Rec.CPU.Applied
		}
		if a.Safety.AllowMemory {
			ca.ProposedMem = ca.Rec.Memory.Applied
		}
		r := int64(w.Replicas)
		a.ReleaseCPUMilli += (ca.Rec.CPU.Current - ca.ProposedCPU) * r
		a.ReleaseMemBytes += (ca.Rec.Memory.Current - ca.ProposedMem) * r
		if ca.Rec.Status == recommend.Overprovisioned {
			a.PotentialCPUMilli += pos(ca.Rec.CPU.Current-ca.Rec.CPU.Target) * r
			a.PotentialMemBytes += pos(ca.Rec.Memory.Current-ca.Rec.Memory.Target) * r
		}
	}
	return a
}

func pos(v int64) int64 {
	if v < 0 {
		return 0
	}
	return v
}

func worstStatus(cs []ContainerAnalysis) recommend.Status {
	order := map[recommend.Status]int{recommend.Insufficient: 4, recommend.Underprovisioned: 3, recommend.Overprovisioned: 2, recommend.RightSized: 1}
	var s recommend.Status = recommend.RightSized
	for _, c := range cs {
		if order[c.Rec.Status] > order[s] {
			s = c.Rec.Status
		}
	}
	return s
}

type Point struct {
	T int64   `json:"t"`
	V float64 `json:"v"`
}

type PodSeries struct {
	Pod    string  `json:"pod"`
	Points []Point `json:"points"`
}

type TimeSeries struct {
	Container string      `json:"container"`
	CPU       []PodSeries `json:"cpuMilli"`
	Memory    []PodSeries `json:"memoryBytes"`
}

// Series returns per-pod usage over the analysis window, downsampled to ≤ ~300 points.
func (e *Engine) Series(ctx context.Context, a *Analysis) ([]TimeSeries, error) {
	win := a.WindowEnd.Sub(a.WindowStart)
	step := win / 300
	if step < e.Cfg.Policy.Step.Duration {
		step = e.Cfg.Policy.Step.Duration
	}
	var out []TimeSeries
	for _, c := range a.Workload.Containers {
		ts := TimeSeries{Container: c.Name}
		cpu, err := e.Prom.Range(ctx, metrics.CPUQuery(a.Workload.Namespace, a.Workload.CurrentRS, c.Name, e.Cfg.Policy.RateWindow.Duration), a.WindowStart, a.WindowEnd, step)
		if err != nil {
			return nil, err
		}
		mem, err := e.Prom.Range(ctx, metrics.MemQuery(a.Workload.Namespace, a.Workload.CurrentRS, c.Name), a.WindowStart, a.WindowEnd, step)
		if err != nil {
			return nil, err
		}
		ts.CPU, ts.Memory = toPod(cpu), toPod(mem)
		out = append(out, ts)
	}
	return out, nil
}

func toPod(ss []metrics.Series) []PodSeries {
	var out []PodSeries
	for _, s := range ss {
		ps := PodSeries{Pod: s.Labels["pod"]}
		for _, p := range s.Samples {
			ps.Points = append(ps.Points, Point{T: p.T.Unix(), V: p.V})
		}
		out = append(out, ps)
	}
	return out
}
