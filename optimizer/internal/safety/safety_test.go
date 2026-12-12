package safety

import (
	"testing"
	"time"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
)

func ok() Facts {
	return Facts{Registered: true, Kind: "Deployment", RevisionAge: 48 * time.Hour, ReplicasStable: true,
		Coverage: 1, ThrottleKnown: true, QoSBefore: "Burstable", QoSAfter: "Burstable", GitChecked: true,
		ReducesCPU: true, ReducesMemory: true}
}

func TestAllPass(t *testing.T) {
	v := Evaluate(ok(), config.Default().Policy)
	if !v.Allowed || !v.AllowCPU || !v.AllowMemory || len(v.Reasons) != 0 {
		t.Fatalf("%+v", v)
	}
}

func TestBlocks(t *testing.T) {
	p := config.Default().Policy
	cases := map[string]struct {
		mut         func(*Facts)
		cpu, memory bool
	}{
		"oom blocks memory only":   {func(f *Facts) { f.OOMKilledObserved = true }, true, false},
		"throttle blocks cpu only": {func(f *Facts) { f.ThrottleRatio = 0.5 }, false, true},
		"unknown throttle":         {func(f *Facts) { f.ThrottleKnown = false }, false, true},
		"hpa":                      {func(f *Facts) { f.HPA = true }, false, false},
		"vpa":                      {func(f *Facts) { f.VPA = true }, false, false},
		"open pr":                  {func(f *Facts) { f.OpenPR = 7 }, false, false},
		"drift":                    {func(f *Facts) { f.GitDrift = "cpu git=1 live=2" }, false, false},
		"recent revision":          {func(f *Facts) { f.RevisionAge = time.Hour }, false, false},
		"low coverage":             {func(f *Facts) { f.Coverage = 0.3 }, false, false},
		"unstable replicas":        {func(f *Facts) { f.ReplicasStable = false }, false, false},
		"restarts":                 {func(f *Facts) { f.RestartsInWindow = 2 }, false, false},
		"qos change":               {func(f *Facts) { f.QoSAfter = "Burstable"; f.QoSBefore = "Guaranteed" }, false, false},
		"statefulset":              {func(f *Facts) { f.Kind = "StatefulSet" }, false, false},
		"unregistered":             {func(f *Facts) { f.Registered = false }, false, false},
		"limitrange":               {func(f *Facts) { f.LimitRangeViolation = "below min" }, false, false},
	}
	for name, c := range cases {
		f := ok()
		c.mut(&f)
		v := Evaluate(f, p)
		if v.AllowCPU != c.cpu || v.AllowMemory != c.memory {
			t.Errorf("%s: cpu=%v mem=%v, want %v %v", name, v.AllowCPU, v.AllowMemory, c.cpu, c.memory)
		}
	}
}

func TestQoS(t *testing.T) {
	if q := QoS([]int64{100}, []int64{64}, []int64{100}, []int64{64}); q != "Guaranteed" {
		t.Fatal(q)
	}
	if q := QoS([]int64{75}, []int64{64}, []int64{100}, []int64{64}); q != "Burstable" {
		t.Fatal(q)
	}
	if q := QoS([]int64{0}, []int64{0}, []int64{0}, []int64{0}); q != "BestEffort" {
		t.Fatal(q)
	}
}
