package engine

import (
	"context"
	"sort"
)

// PodPlacement is one running pod on one node with its requests and current usage.
// It feeds the dashboard's 3D cluster view: request is the reserved volume,
// usage is what is actually consumed, and node capacity minus all requests is
// cluster-level idle. Usage is nil when Prometheus has no sample (never 0).
type PodPlacement struct {
	Namespace   string   `json:"namespace"`
	Pod         string   `json:"pod"`
	Node        string   `json:"node"`
	ReqCPUMilli float64  `json:"requestCpuMilli"`
	ReqMemBytes float64  `json:"requestMemBytes"`
	UseCPUMilli *float64 `json:"usageCpuMilli"`
	UseMemBytes *float64 `json:"usageMemBytes"`
}

const runningPods = `max by(namespace,pod)(kube_pod_status_phase{phase="Running"}==1)`

// placements reads pod→node mapping and per-pod requests/usage from Prometheus
// (kube-state-metrics + cAdvisor). Read-only; no Kubernetes API calls.
func (e *Engine) placements(ctx context.Context) ([]PodPlacement, error) {
	nodes, err := e.Prom.Instant(ctx, `max by(namespace,pod,node)(kube_pod_info{node!=""}) * on(namespace,pod) group_left() `+runningPods)
	if err != nil {
		return nil, err
	}
	type key struct{ ns, pod string }
	byKey := map[key]*PodPlacement{}
	for _, s := range nodes {
		k := key{s.Labels["namespace"], s.Labels["pod"]}
		byKey[k] = &PodPlacement{Namespace: k.ns, Pod: k.pod, Node: s.Labels["node"]}
	}
	each := func(q string, set func(p *PodPlacement, v float64)) {
		ss, err := e.Prom.Instant(ctx, q)
		if err != nil {
			return
		}
		for _, s := range ss {
			if p := byKey[key{s.Labels["namespace"], s.Labels["pod"]}]; p != nil && len(s.Samples) > 0 {
				set(p, s.Samples[0].V)
			}
		}
	}
	each(`sum by(namespace,pod)(kube_pod_container_resource_requests{resource="cpu"})*1000`, func(p *PodPlacement, v float64) { p.ReqCPUMilli = v })
	each(`sum by(namespace,pod)(kube_pod_container_resource_requests{resource="memory"})`, func(p *PodPlacement, v float64) { p.ReqMemBytes = v })
	each(`sum by(namespace,pod)(rate(container_cpu_usage_seconds_total{container!="",image!=""}[5m]))*1000`, func(p *PodPlacement, v float64) { p.UseCPUMilli = &v })
	each(`sum by(namespace,pod)(container_memory_working_set_bytes{container!="",image!=""})`, func(p *PodPlacement, v float64) { p.UseMemBytes = &v })

	out := make([]PodPlacement, 0, len(byKey))
	for _, p := range byKey {
		out = append(out, *p)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Node != out[j].Node {
			return out[i].Node < out[j].Node
		}
		if out[i].Namespace != out[j].Namespace {
			return out[i].Namespace < out[j].Namespace
		}
		return out[i].Pod < out[j].Pod
	})
	return out, nil
}
