package recommend

import (
	"testing"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
)

func policy() config.Policy { return config.Default().Policy }

func TestPercentileNearestRank(t *testing.T) {
	xs := []float64{5, 1, 4, 2, 3, 6, 7, 8, 9, 10}
	if got := Percentile(xs, 0.95); got != 10 {
		t.Fatalf("p95 = %v, want 10", got)
	}
	if got := Percentile(xs, 0.5); got != 5 {
		t.Fatalf("p50 = %v, want 5", got)
	}
	if xs[0] != 5 {
		t.Fatal("input mutated")
	}
}

func TestOverprovisionedIsStepLimited(t *testing.T) {
	// 2000m request, P95 100m → target 120m, but max 25% step → 1500m
	in := Input{CPURequestMilli: 2000, MemRequestBytes: 1024 * MiB, CPULimitMilli: 4000, MemLimitBytes: 2048 * MiB,
		Stats: Stats{CPUP95Milli: 100, MemMaxBytes: 100 * MiB, CPUSamples: 100, MemSamples: 100, Coverage: 1}}
	r := Recommend(in, policy())
	if r.Status != Overprovisioned || !r.Reducible {
		t.Fatalf("status = %s", r.Status)
	}
	if r.CPU.Target != 120 || r.CPU.Applied != 1500 {
		t.Fatalf("cpu target/applied = %d/%d", r.CPU.Target, r.CPU.Applied)
	}
	if r.Memory.Target != 128*MiB || r.Memory.Applied != 768*MiB {
		t.Fatalf("mem target/applied = %d/%d", r.Memory.Target/MiB, r.Memory.Applied/MiB)
	}
}

func TestTargetWithinStepIsUsedDirectly(t *testing.T) {
	in := Input{CPURequestMilli: 200, MemRequestBytes: 256 * MiB,
		Stats: Stats{CPUP95Milli: 140, MemMaxBytes: 180 * MiB, CPUSamples: 10, MemSamples: 10, Coverage: 1}}
	r := Recommend(in, policy())
	if r.CPU.Applied != 170 { // 140*1.2=168 → 170
		t.Fatalf("cpu applied = %d", r.CPU.Applied)
	}
	if r.Memory.Applied != 232*MiB { // 225 → 232 (8Mi steps)
		t.Fatalf("mem applied = %dMi", r.Memory.Applied/MiB)
	}
}

func TestInsufficientCoverageWithholds(t *testing.T) {
	in := Input{CPURequestMilli: 1000, MemRequestBytes: 512 * MiB,
		Stats: Stats{CPUP95Milli: 10, MemMaxBytes: 10 * MiB, CPUSamples: 10, MemSamples: 10, Coverage: 0.5}}
	r := Recommend(in, policy())
	if r.Status != Insufficient || r.Reducible {
		t.Fatalf("status = %s", r.Status)
	}
}

func TestNoSamplesIsNotZeroUsage(t *testing.T) {
	r := Recommend(Input{CPURequestMilli: 1000, MemRequestBytes: 512 * MiB, Stats: Stats{Coverage: 1}}, policy())
	if r.Status != Insufficient {
		t.Fatalf("missing samples must withhold, got %s", r.Status)
	}
}

func TestUnderprovisionedNeverReduces(t *testing.T) {
	in := Input{CPURequestMilli: 100, MemRequestBytes: 512 * MiB,
		Stats: Stats{CPUP95Milli: 150, MemMaxBytes: 50 * MiB, CPUSamples: 10, MemSamples: 10, Coverage: 1}}
	r := Recommend(in, policy())
	if r.Status != Underprovisioned || r.Reducible || r.Memory.Applied != r.Memory.Current {
		t.Fatalf("got %+v", r)
	}
}

func TestSmallChangeIsRightSized(t *testing.T) {
	in := Input{CPURequestMilli: 100, MemRequestBytes: 128 * MiB,
		Stats: Stats{CPUP95Milli: 80, MemMaxBytes: 100 * MiB, CPUSamples: 10, MemSamples: 10, Coverage: 1}}
	r := Recommend(in, policy())
	if r.Status != RightSized || r.Reducible {
		t.Fatalf("got %s cpu %d mem %d", r.Status, r.CPU.Applied, r.Memory.Applied/MiB)
	}
}

func TestComputeStatsCoverage(t *testing.T) {
	st := ComputeStats([]float64{1, 2, 3}, []float64{10, 20}, 4, 0.95)
	if st.Coverage != 0.5 || st.CPUMaxMilli != 3 || st.MemMaxBytes != 20 {
		t.Fatalf("%+v", st)
	}
}
