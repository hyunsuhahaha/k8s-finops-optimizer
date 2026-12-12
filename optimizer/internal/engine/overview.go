package engine

import (
	"context"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/kube"
)

type NamespaceUsage struct {
	Namespace   string   `json:"namespace"`
	ReqCPUMilli float64  `json:"requestCpuMilli"`
	ReqMemBytes float64  `json:"requestMemBytes"`
	UseCPUMilli *float64 `json:"usageCpuMilli"` // nil = unknown
	UseMemBytes *float64 `json:"usageMemBytes"`
}

type Overview struct {
	DemoMode         bool             `json:"demoMode"`
	Nodes            []kube.Node      `json:"nodes"`
	AllocCPUMilli    int64            `json:"allocatableCpuMilli"`
	AllocMemBytes    int64            `json:"allocatableMemBytes"`
	ReqCPUMilli      int64            `json:"requestedCpuMilli"`
	ReqMemBytes      int64            `json:"requestedMemBytes"`
	UseCPUMilli      *float64         `json:"usageCpuMilli"`
	UseMemBytes      *float64         `json:"usageMemBytes"`
	Namespaces       []NamespaceUsage `json:"namespaces"`
	Workloads        int              `json:"workloads"`
	Managed          int              `json:"managed"`
	ExcludedBySafety int              `json:"excludedBySafety"`
	ExcludedKinds    int              `json:"excludedKinds"`      // StatefulSet/DaemonSet/system namespace
	ReleasableCPU    int64            `json:"releasableCpuMilli"` // this round, safety-approved
	ReleasableMem    int64            `json:"releasableMemBytes"`
	PotentialCPU     int64            `json:"potentialCpuMilli"` // policy target, all overprovisioned
	PotentialMem     int64            `json:"potentialMemBytes"`
	Analyses         []Analysis       `json:"analyses"`
	Pods             []PodPlacement   `json:"pods"` // for the 3D cluster view; empty if Prometheus is unavailable
}

func (e *Engine) Overview(ctx context.Context) (*Overview, error) {
	as, inv, err := e.AnalyzeAll(ctx)
	if err != nil {
		return nil, err
	}
	o := &Overview{DemoMode: e.Cfg.DemoMode, Nodes: inv.Nodes, Workloads: len(as), ExcludedKinds: len(inv.Excluded), Analyses: as}
	for _, n := range inv.Nodes {
		o.AllocCPUMilli += n.AllocCPUMilli
		o.AllocMemBytes += n.AllocMemBytes
		o.ReqCPUMilli += n.ReqCPUMilli
		o.ReqMemBytes += n.ReqMemBytes
	}
	for _, a := range as {
		if a.Managed {
			o.Managed++
		}
		if !a.Safety.Allowed {
			o.ExcludedBySafety++
		}
		o.ReleasableCPU += a.ReleaseCPUMilli
		o.ReleasableMem += a.ReleaseMemBytes
		o.PotentialCPU += a.PotentialCPUMilli
		o.PotentialMem += a.PotentialMemBytes
	}
	if v, ok, err := e.Prom.Scalar(ctx, `sum(rate(container_cpu_usage_seconds_total{container!="",image!=""}[5m]))*1000`); err == nil && ok {
		o.UseCPUMilli = &v
	}
	if v, ok, err := e.Prom.Scalar(ctx, `sum(container_memory_working_set_bytes{container!="",image!=""})`); err == nil && ok {
		o.UseMemBytes = &v
	}
	byNS := map[string]*NamespaceUsage{}
	get := func(ns string) *NamespaceUsage {
		if byNS[ns] == nil {
			byNS[ns] = &NamespaceUsage{Namespace: ns}
		}
		return byNS[ns]
	}
	if ss, err := e.Prom.Instant(ctx, `sum by(namespace)(kube_pod_container_resource_requests{resource="cpu"} * on(namespace,pod) group_left() max by(namespace,pod)(kube_pod_status_phase{phase="Running"}==1))*1000`); err == nil {
		for _, s := range ss {
			if len(s.Samples) > 0 {
				get(s.Labels["namespace"]).ReqCPUMilli = s.Samples[0].V
			}
		}
	}
	if ss, err := e.Prom.Instant(ctx, `sum by(namespace)(kube_pod_container_resource_requests{resource="memory"} * on(namespace,pod) group_left() max by(namespace,pod)(kube_pod_status_phase{phase="Running"}==1))`); err == nil {
		for _, s := range ss {
			if len(s.Samples) > 0 {
				get(s.Labels["namespace"]).ReqMemBytes = s.Samples[0].V
			}
		}
	}
	if ss, err := e.Prom.Instant(ctx, `sum by(namespace)(rate(container_cpu_usage_seconds_total{container!="",image!=""}[5m]))*1000`); err == nil {
		for _, s := range ss {
			if len(s.Samples) > 0 {
				v := s.Samples[0].V
				get(s.Labels["namespace"]).UseCPUMilli = &v
			}
		}
	}
	if ss, err := e.Prom.Instant(ctx, `sum by(namespace)(container_memory_working_set_bytes{container!="",image!=""})`); err == nil {
		for _, s := range ss {
			if len(s.Samples) > 0 {
				v := s.Samples[0].V
				get(s.Labels["namespace"]).UseMemBytes = &v
			}
		}
	}
	if ps, err := e.placements(ctx); err == nil {
		o.Pods = ps
	}
	for _, n := range byNS {
		o.Namespaces = append(o.Namespaces, *n)
	}
	return o, nil
}
