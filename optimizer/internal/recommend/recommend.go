// Package recommend turns observed usage statistics into request recommendations.
// It is pure (no I/O) so the policy can be unit-tested and later swapped (e.g. for KRR).
package recommend

import (
	"fmt"
	"math"
	"sort"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
)

const MiB = 1 << 20

type Status string

const (
	Overprovisioned  Status = "Overprovisioned"
	Underprovisioned Status = "Underprovisioned"
	RightSized       Status = "RightSized"
	Insufficient     Status = "InsufficientData"
)

// Stats are computed over pooled samples of every replica of the current revision.
type Stats struct {
	CPUAvgMilli float64 `json:"cpuAvgMilli"`
	CPUP95Milli float64 `json:"cpuP95Milli"`
	CPUMaxMilli float64 `json:"cpuMaxMilli"`
	MemAvgBytes float64 `json:"memAvgBytes"`
	MemMaxBytes float64 `json:"memMaxBytes"`
	CPUSamples  int     `json:"cpuSamples"`
	MemSamples  int     `json:"memSamples"`
	Expected    int     `json:"expectedSamples"`
	Coverage    float64 `json:"coverage"` // min(cpu, mem) coverage
}

type Input struct {
	CPURequestMilli int64 // 0 = not set
	MemRequestBytes int64
	CPULimitMilli   int64 // 0 = no limit
	MemLimitBytes   int64
	Stats           Stats
}

type Resource struct {
	Current int64 `json:"current"`
	Target  int64 `json:"target"`  // policy target (may be > 25% away)
	Applied int64 `json:"applied"` // value for this change (step-limited)
	Limit   int64 `json:"limit"`
}

type Result struct {
	Status    Status   `json:"status"`
	CPU       Resource `json:"cpuMilli"`
	Memory    Resource `json:"memoryBytes"`
	Notes     []string `json:"notes"`
	Reducible bool     `json:"reducible"` // applied < current for at least one resource
}

// Percentile uses the nearest-rank method; the input is not modified.
func Percentile(xs []float64, p float64) float64 {
	if len(xs) == 0 {
		return math.NaN()
	}
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	rank := int(math.Ceil(p*float64(len(s)))) - 1
	if rank < 0 {
		rank = 0
	}
	return s[rank]
}

// ComputeStats pools samples; CPUP95Milli holds the configured percentile (0.95 by default).
func ComputeStats(cpuMilli, memBytes []float64, expected int, cpuPercentile float64) Stats {
	st := Stats{CPUSamples: len(cpuMilli), MemSamples: len(memBytes), Expected: expected}
	if len(cpuMilli) > 0 {
		st.CPUAvgMilli, st.CPUMaxMilli = avgMax(cpuMilli)
		st.CPUP95Milli = Percentile(cpuMilli, cpuPercentile)
	}
	if len(memBytes) > 0 {
		st.MemAvgBytes, st.MemMaxBytes = avgMax(memBytes)
	}
	if expected > 0 {
		st.Coverage = math.Min(float64(len(cpuMilli)), float64(len(memBytes))) / float64(expected)
		if st.Coverage > 1 {
			st.Coverage = 1
		}
	}
	return st
}

func avgMax(xs []float64) (float64, float64) {
	sum, mx := 0.0, math.Inf(-1)
	for _, x := range xs {
		sum += x
		mx = math.Max(mx, x)
	}
	return sum / float64(len(xs)), mx
}

func roundUp(v float64, step int64) int64 {
	if step <= 0 {
		return int64(math.Ceil(v))
	}
	return int64(math.Ceil(v/float64(step))) * step
}

// Recommend applies: target = usage × headroom, rounded up, ≥ minimum; applied = max(target,
// current × (1 − maxStepDown)), never above the limit. It never recommends increases as a change to
// apply; underprovisioning is reported via Status.
func Recommend(in Input, p config.Policy) Result {
	r := Result{
		CPU:    Resource{Current: in.CPURequestMilli, Limit: in.CPULimitMilli},
		Memory: Resource{Current: in.MemRequestBytes, Limit: in.MemLimitBytes},
	}
	st := in.Stats
	if st.CPUSamples == 0 || st.MemSamples == 0 || st.Coverage < p.MinCoverage {
		r.Status = Insufficient
		r.Notes = append(r.Notes, fmt.Sprintf("data coverage %.0f%% < required %.0f%%", st.Coverage*100, p.MinCoverage*100))
		return r
	}
	r.CPU.Target = max64(roundUp(st.CPUP95Milli*p.CPUHeadroom, p.CPUStepMilli), p.MinCPUMilli)
	r.Memory.Target = max64(roundUp(st.MemMaxBytes*p.MemHeadroom, p.MemStepMiB*MiB), p.MinMemMiB*MiB)

	r.CPU.Applied = stepLimit(r.CPU, p.MaxStepDown, p.CPUStepMilli)
	r.Memory.Applied = stepLimit(r.Memory, p.MaxStepDown, p.MemStepMiB*MiB)

	under := false
	if in.CPURequestMilli > 0 && st.CPUP95Milli > float64(in.CPURequestMilli) {
		under = true
		r.Notes = append(r.Notes, fmt.Sprintf("CPU P95 %.0fm exceeds request %dm: consider increasing to %dm", st.CPUP95Milli, in.CPURequestMilli, r.CPU.Target))
	}
	if in.MemRequestBytes > 0 && st.MemMaxBytes > float64(in.MemRequestBytes) {
		under = true
		r.Notes = append(r.Notes, fmt.Sprintf("memory peak %.0fMi exceeds request %dMi: consider increasing to %dMi", st.MemMaxBytes/MiB, in.MemRequestBytes/MiB, r.Memory.Target/MiB))
	}
	cpuRed := reduction(r.CPU)
	memRed := reduction(r.Memory)
	r.Reducible = cpuRed >= p.MinReductionRatio || memRed >= p.MinReductionRatio
	if !r.Reducible {
		// keep the current values for anything below the noise threshold
		r.CPU.Applied, r.Memory.Applied = r.CPU.Current, r.Memory.Current
	} else {
		if cpuRed < p.MinReductionRatio {
			r.CPU.Applied = r.CPU.Current
		}
		if memRed < p.MinReductionRatio {
			r.Memory.Applied = r.Memory.Current
		}
	}
	switch {
	case under:
		r.Status = Underprovisioned
		r.Reducible = false
		r.CPU.Applied, r.Memory.Applied = r.CPU.Current, r.Memory.Current
	case r.Reducible:
		r.Status = Overprovisioned
		if r.CPU.Applied > r.CPU.Target || r.Memory.Applied > r.Memory.Target {
			r.Notes = append(r.Notes, fmt.Sprintf("step-limited to %.0f%% reduction per change; further reduction needs a new observation window", p.MaxStepDown*100))
		}
	default:
		r.Status = RightSized
	}
	return r
}

func stepLimit(res Resource, maxDown float64, step int64) int64 {
	if res.Current <= 0 {
		return res.Target // request not set: nothing to step from (never auto-PR'd, see safety)
	}
	if res.Target >= res.Current {
		return res.Current
	}
	floor := roundUp(float64(res.Current)*(1-maxDown), step)
	if floor > res.Current {
		floor = res.Current
	}
	return max64(res.Target, floor)
}

func reduction(r Resource) float64 {
	if r.Current <= 0 || r.Applied >= r.Current {
		return 0
	}
	return float64(r.Current-r.Applied) / float64(r.Current)
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
