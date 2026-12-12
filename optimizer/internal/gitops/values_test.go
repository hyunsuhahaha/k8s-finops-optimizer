package gitops

import (
	"strings"
	"testing"
)

const vals = `replicaCount: 2 # two replicas
env:
  CPU_WORK_MS: "4"
resources:
  requests:
    cpu: 1000m
    memory: 512Mi
  limits:
    cpu: 2000m
    memory: 1Gi
`

func TestReadWriteRequests(t *testing.T) {
	r, err := ReadRequests([]byte(vals), "resources.requests")
	if err != nil || r.CPUMilli != 1000 || r.MemBytes != 512<<20 {
		t.Fatalf("%+v %v", r, err)
	}
	out, err := WriteRequests([]byte(vals), "resources.requests", Requests{CPUMilli: 750, MemBytes: 384 << 20})
	if err != nil {
		t.Fatal(err)
	}
	s := string(out)
	for _, want := range []string{"cpu: 750m", "memory: 384Mi", "# two replicas", `CPU_WORK_MS: "4"`, "cpu: 2000m", "memory: 1Gi"} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %q in\n%s", want, s)
		}
	}
	r2, _ := ReadRequests(out, "resources.requests")
	if r2.CPUMilli != 750 || r2.MemBytes != 384<<20 {
		t.Fatalf("%+v", r2)
	}
}

func TestWriteRequiresExistingPath(t *testing.T) {
	if _, err := WriteRequests([]byte("a: 1\n"), "resources.requests", Requests{CPUMilli: 1}); err == nil {
		t.Fatal("expected error")
	}
}
