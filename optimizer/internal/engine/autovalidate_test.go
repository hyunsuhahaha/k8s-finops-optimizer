package engine

import (
	"encoding/json"
	"testing"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/kube"
)

func TestAppliedState(t *testing.T) {
	meta := &PRMeta{Containers: map[string]ContainerChange{
		"app": {Before: gitops.Requests{CPUMilli: 400, MemBytes: 128 << 20}, After: gitops.Requests{CPUMilli: 300, MemBytes: 96 << 20}},
	}}
	w := func(cpu, mem int64, ready int32) *kube.Workload {
		return &kube.Workload{Replicas: 1, ReadyReplicas: ready, UpdatedReplicas: 1, Generation: 2, ObservedGen: 2,
			Containers: []kube.ContainerSpec{{Name: "app", CPURequest: cpu, MemRequest: mem}}}
	}
	cases := []struct {
		name string
		w    *kube.Workload
		want bool
	}{
		{"applied", w(300, 96<<20, 1), true},
		{"not synced", w(400, 128<<20, 1), false},
		{"half synced", w(300, 128<<20, 1), false},
		{"rolling", w(300, 96<<20, 0), false},
		{"missing", nil, false},
	}
	for _, c := range cases {
		if got, note := appliedState(c.w, meta); got != c.want {
			t.Errorf("%s: applied=%v (%s), want %v", c.name, got, note, c.want)
		}
	}
}

// The comment markers are the only state; they must round-trip what the dashboard and the
// poller read back after a restart.
func TestCommentMarkers(t *testing.T) {
	lr := LoadResult{RateRPS: 50, P95: 41.5, CPUReq: "400m"}
	j, _ := json.Marshal(lr)
	body := "## Baseline\n\n<!-- finops-baseline " + string(j) + " -->"
	m := baselineRe.FindStringSubmatch(body)
	if m == nil {
		t.Fatal("baseline marker not found")
	}
	var back LoadResult
	if err := json.Unmarshal([]byte(m[1]), &back); err != nil || back.P95 != 41.5 || back.CPUReq != "400m" {
		t.Fatalf("round trip: %+v %v", back, err)
	}
	if m := autoRevertRe.FindStringSubmatch(`x <!-- finops-autorevert {"revertPr":7} --> y`); m == nil || m[1] != `{"revertPr":7}` {
		t.Fatalf("autorevert marker: %v", m)
	}
	if !skipRe.MatchString("<!-- finops-validation-skipped -->") {
		t.Fatal("skip marker")
	}
	// a validation comment must not be mistaken for a baseline and vice versa
	if baselineRe.MatchString(`<!-- finops-validation {"passed":true} -->`) || validationRe.MatchString(body) {
		t.Fatal("markers overlap")
	}
}
