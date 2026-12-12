// Package config loads optimizer settings. All thresholds and headroom factors live here
// instead of being hard-coded.
package config

import (
	"fmt"
	"os"
	"time"

	"sigs.k8s.io/yaml"
)

type Duration struct{ time.Duration }

func (d *Duration) UnmarshalJSON(b []byte) error {
	var s string
	if err := yaml.Unmarshal(b, &s); err != nil {
		return err
	}
	v, err := time.ParseDuration(s)
	if err != nil {
		return err
	}
	d.Duration = v
	return nil
}

func (d Duration) MarshalJSON() ([]byte, error) { return []byte(`"` + d.String() + `"`), nil }

type Policy struct {
	ObservationWindow Duration `json:"observationWindow"` // look-back window
	MinObservation    Duration `json:"minObservation"`    // min age of current revision
	Step              Duration `json:"step"`              // Prometheus range step
	RateWindow        Duration `json:"rateWindow"`        // rate() window for CPU counters
	MinCoverage       float64  `json:"minCoverage"`
	CPUPercentile     float64  `json:"cpuPercentile"`
	CPUHeadroom       float64  `json:"cpuHeadroom"`
	MemHeadroom       float64  `json:"memHeadroom"`
	MaxStepDown       float64  `json:"maxStepDown"`
	CPUStepMilli      int64    `json:"cpuStepMilli"`
	MemStepMiB        int64    `json:"memStepMiB"`
	MinCPUMilli       int64    `json:"minCpuMilli"`
	MinMemMiB         int64    `json:"minMemMiB"`
	MaxThrottleRatio  float64  `json:"maxThrottleRatio"`
	MinReductionRatio float64  `json:"minReductionRatio"` // ignore changes smaller than this
}

type Workload struct {
	Namespace   string `json:"namespace"`
	Deployment  string `json:"deployment"`
	ValuesFile  string `json:"valuesFile"`
	ChartPath   string `json:"chartPath"`
	ReleaseName string `json:"releaseName"`
	ArgoApp     string `json:"argoApp"`
	// container name -> dotted path of its requests map in the values file
	Containers map[string]string `json:"containers"`
	// LoadTest opts the workload into automatic post-change validation (nil = manual only).
	LoadTest *LoadTest `json:"loadTest,omitempty"`
}

// LoadTest is the fixed k6 profile used before and after a change of one workload.
type LoadTest struct {
	URL      string  `json:"url"`      // default http://<deployment>.<namespace>.svc.cluster.local/
	RateRPS  float64 `json:"rateRps"`  // constant arrival rate
	Duration string  `json:"duration"` // measured part, e.g. "60s"
	Warmup   string  `json:"warmup"`   // excluded from the result, e.g. "15s"
}

// AutoValidation runs k6 from the optimizer process itself (no Jobs: RBAC stays read-only).
//   - when an optimize PR is opened: baseline run at the current (before) values, posted as a PR comment
//   - when a merged PR is applied (Argo CD synced, rollout complete): after run, compared, posted
//   - if it fails and AutoRevert is set: a revert PR is opened. Merging it is still a human decision.
//
// Recheck re-analyses open optimize PRs and comments when their evidence no longer holds.
type Recheck struct {
	Enabled  bool     `json:"enabled"`
	Interval Duration `json:"interval"`
}

type AutoValidation struct {
	Enabled    bool     `json:"enabled"`
	K6Binary   string   `json:"k6Binary"`
	Script     string   `json:"script"`
	Interval   Duration `json:"interval"` // how often merged PRs are checked
	Lookback   Duration `json:"lookback"` // only PRs merged within this window are validated
	Settle     Duration `json:"settle"`   // wait after the rollout completes before measuring
	AutoRevert bool     `json:"autoRevert"`
	// ConfirmDelay: a failed run is repeated once after this delay, and the change counts as failed
	// only if the second run fails too. A fresh pod under contention can measure badly for a short
	// while after rollout; one bad run should not open a revert PR. 0 disables the confirmation run.
	ConfirmDelay Duration `json:"confirmDelay"`
}

type GitHub struct {
	Owner      string `json:"owner"`
	Repo       string `json:"repo"`
	BaseBranch string `json:"baseBranch"`
	TokenEnv   string `json:"tokenEnv"`
}

type Validation struct {
	MinThroughputRatio  float64        `json:"minThroughputRatio"`
	MaxP95IncreaseRatio float64        `json:"maxP95IncreaseRatio"`
	MaxP95Ms            float64        `json:"maxP95Ms"`
	MaxErrorRate        float64        `json:"maxErrorRate"`
	Auto                AutoValidation `json:"auto"`
}

type Config struct {
	Listen            string     `json:"listen"`
	PrometheusURL     string     `json:"prometheusURL"`
	ArgoNamespace     string     `json:"argoNamespace"`
	DemoMode          bool       `json:"demoMode"`
	HelmBinary        string     `json:"helmBinary"`
	StaticDir         string     `json:"staticDir"`
	ExcludeNamespaces []string   `json:"excludeNamespaces"`
	Policy            Policy     `json:"policy"`
	GitHub            GitHub     `json:"github"`
	Validation        Validation `json:"validation"`
	Recheck           Recheck    `json:"recheck"`
	Workloads         []Workload `json:"workloads"`
}

func Load(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	c := Default()
	if err := yaml.Unmarshal(b, c); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return c, c.validate()
}

func Default() *Config {
	return &Config{
		Listen:            ":8090",
		ArgoNamespace:     "argocd",
		HelmBinary:        "helm",
		ExcludeNamespaces: []string{"kube-system", "kube-public", "kube-node-lease", "argocd", "monitoring", "finops-system"},
		Policy: Policy{
			ObservationWindow: Duration{7 * 24 * time.Hour},
			MinObservation:    Duration{24 * time.Hour},
			Step:              Duration{5 * time.Minute},
			RateWindow:        Duration{5 * time.Minute},
			MinCoverage:       0.8,
			CPUPercentile:     0.95,
			CPUHeadroom:       1.2,
			MemHeadroom:       1.25,
			MaxStepDown:       0.25,
			CPUStepMilli:      10,
			MemStepMiB:        8,
			MinCPUMilli:       10,
			MinMemMiB:         16,
			MaxThrottleRatio:  0.10,
			MinReductionRatio: 0.05,
		},
		GitHub:  GitHub{BaseBranch: "main", TokenEnv: "GITHUB_TOKEN"},
		Recheck: Recheck{Enabled: true, Interval: Duration{2 * time.Minute}},
		Validation: Validation{MinThroughputRatio: 0.95, MaxP95IncreaseRatio: 1.2, MaxP95Ms: 200, MaxErrorRate: 0.01,
			Auto: AutoValidation{K6Binary: "k6", Script: "/app/k6/script.js", Interval: Duration{30 * time.Second},
				Lookback: Duration{24 * time.Hour}, Settle: Duration{60 * time.Second}, ConfirmDelay: Duration{60 * time.Second}}},
	}
}

func (c *Config) validate() error {
	p := c.Policy
	if p.CPUHeadroom < 1 || p.MemHeadroom < 1 {
		return fmt.Errorf("headroom factors must be >= 1")
	}
	if p.MaxStepDown <= 0 || p.MaxStepDown >= 1 {
		return fmt.Errorf("maxStepDown must be in (0,1)")
	}
	if p.Step.Duration <= 0 || p.ObservationWindow.Duration <= p.Step.Duration {
		return fmt.Errorf("invalid observation window/step")
	}
	for _, w := range c.Workloads {
		if w.Namespace == "" || w.Deployment == "" || w.ValuesFile == "" || len(w.Containers) == 0 {
			return fmt.Errorf("workload %s/%s: namespace, deployment, valuesFile and containers are required", w.Namespace, w.Deployment)
		}
	}
	return nil
}

func (c *Config) Find(ns, name string) *Workload {
	for i := range c.Workloads {
		if c.Workloads[i].Namespace == ns && c.Workloads[i].Deployment == name {
			return &c.Workloads[i]
		}
	}
	return nil
}
