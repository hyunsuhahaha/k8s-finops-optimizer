package config

import (
	"os"
	"path/filepath"
	"testing"

	"sigs.k8s.io/yaml"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
)

var repoRoot = filepath.Join("..", "..", "..")

// configFrom extracts the `config:` block of a Helm values file and decodes it strictly, so a
// misspelled key (which the optimizer would silently ignore) fails the test.
func configFrom(t *testing.T, valuesPath string) *Config {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(repoRoot, valuesPath))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Config map[string]any `json:"config"`
	}
	if err := yaml.Unmarshal(b, &v); err != nil {
		t.Fatalf("%s: %v", valuesPath, err)
	}
	raw, _ := yaml.Marshal(v.Config)
	c := Default()
	if err := yaml.UnmarshalStrict(raw, c); err != nil {
		t.Fatalf("%s: config block: %v", valuesPath, err)
	}
	if err := c.validate(); err != nil {
		t.Fatalf("%s: %v", valuesPath, err)
	}
	return c
}

func TestChartDefaultConfigIsValid(t *testing.T) {
	configFrom(t, "deploy/charts/optimizer/values.yaml")
}

// Every registered workload must point at a values file that exists in Git and contains the
// requests path the optimizer will edit; otherwise the first PR for it fails at runtime.
func TestPlatformConfigMatchesRepository(t *testing.T) {
	c := configFrom(t, "deploy/platform/optimizer-values.yaml")
	if len(c.Workloads) == 0 {
		t.Fatal("no workloads registered")
	}
	for _, w := range c.Workloads {
		vals, err := os.ReadFile(filepath.Join(repoRoot, w.ValuesFile))
		if err != nil {
			t.Errorf("%s/%s: values file: %v", w.Namespace, w.Deployment, err)
			continue
		}
		if _, err := os.Stat(filepath.Join(repoRoot, w.ChartPath, "Chart.yaml")); err != nil {
			t.Errorf("%s/%s: chart: %v", w.Namespace, w.Deployment, err)
		}
		for name, path := range w.Containers {
			r, err := gitops.ReadRequests(vals, path)
			if err != nil || r.CPUMilli <= 0 || r.MemBytes <= 0 {
				t.Errorf("%s/%s container %s: requests at %q in %s: %+v %v", w.Namespace, w.Deployment, name, path, w.ValuesFile, r, err)
			}
		}
		if w.LoadTest != nil && w.LoadTest.RateRPS <= 0 {
			t.Errorf("%s/%s: loadTest.rateRps must be > 0", w.Namespace, w.Deployment)
		}
	}
}
