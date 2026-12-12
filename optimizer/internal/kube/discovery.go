// Package kube reads cluster state with a read-only client.
package kube

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

type Client struct {
	K   kubernetes.Interface
	Dyn dynamic.Interface
}

func New() (*Client, error) {
	cfg, err := rest.InClusterConfig()
	if err != nil {
		kc := os.Getenv("KUBECONFIG")
		if kc == "" {
			home, _ := os.UserHomeDir()
			kc = filepath.Join(home, ".kube", "config")
		}
		cfg, err = clientcmd.BuildConfigFromFlags("", kc)
		if err != nil {
			return nil, fmt.Errorf("kubeconfig: %w", err)
		}
	}
	k, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	d, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	return &Client{K: k, Dyn: d}, nil
}

type ContainerSpec struct {
	Name           string `json:"name"`
	CPURequest     int64  `json:"cpuRequestMilli"`
	MemRequest     int64  `json:"memRequestBytes"`
	CPULimit       int64  `json:"cpuLimitMilli"`
	MemLimit       int64  `json:"memLimitBytes"`
	Restarts       int32  `json:"restarts"`
	LastTerminated string `json:"lastTerminatedReason,omitempty"`
}

type Workload struct {
	Namespace       string          `json:"namespace"`
	Name            string          `json:"name"`
	Kind            string          `json:"kind"`
	Replicas        int32           `json:"replicas"`
	ReadyReplicas   int32           `json:"readyReplicas"`
	UpdatedReplicas int32           `json:"updatedReplicas"`
	Generation      int64           `json:"generation"`
	ObservedGen     int64           `json:"observedGeneration"`
	Revision        string          `json:"revision"`
	CurrentRS       string          `json:"currentReplicaSet"`
	RSCreated       metav1.Time     `json:"revisionCreated"`
	Containers      []ContainerSpec `json:"containers"`
	Pods            []string        `json:"pods"`
	HPA             bool            `json:"hpa"`
	VPA             bool            `json:"vpa"`
	QoS             string          `json:"qosClass"`
}

func (w Workload) Container(name string) *ContainerSpec {
	for i := range w.Containers {
		if w.Containers[i].Name == name {
			return &w.Containers[i]
		}
	}
	return nil
}

// RolloutComplete mirrors `kubectl rollout status` conditions.
func (w Workload) RolloutComplete() bool {
	return w.ObservedGen >= w.Generation && w.UpdatedReplicas == w.Replicas && w.ReadyReplicas == w.Replicas
}

type Inventory struct {
	Deployments []Workload `json:"deployments"`
	Excluded    []Workload `json:"excluded"` // StatefulSets, DaemonSets, system namespaces
	Nodes       []Node     `json:"nodes"`
}

type Node struct {
	Name          string `json:"name"`
	AllocCPUMilli int64  `json:"allocatableCpuMilli"`
	AllocMemBytes int64  `json:"allocatableMemBytes"`
	ReqCPUMilli   int64  `json:"requestedCpuMilli"`
	ReqMemBytes   int64  `json:"requestedMemBytes"`
}

func (c *Client) Discover(ctx context.Context, excluded map[string]bool) (*Inventory, error) {
	inv := &Inventory{}
	deps, err := c.K.AppsV1().Deployments("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	rss, err := c.K.AppsV1().ReplicaSets("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	pods, err := c.K.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	hpas, err := c.K.AutoscalingV2().HorizontalPodAutoscalers("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	hpaTargets := map[string]bool{}
	for _, h := range hpas.Items {
		if h.Spec.ScaleTargetRef.Kind == "Deployment" {
			hpaTargets[h.Namespace+"/"+h.Spec.ScaleTargetRef.Name] = true
		}
	}
	vpaTargets := c.vpaTargets(ctx)

	// ownerReference chains: Pod -> ReplicaSet -> Deployment
	rsOwner := map[string]string{} // ns/rs -> deployment
	rsByKey := map[string]appsv1.ReplicaSet{}
	for _, rs := range rss.Items {
		rsByKey[rs.Namespace+"/"+rs.Name] = rs
		if o := metav1.GetControllerOf(&rs); o != nil && o.Kind == "Deployment" {
			rsOwner[rs.Namespace+"/"+rs.Name] = o.Name
		}
	}
	podsByDeploy := map[string][]corev1.Pod{}
	for _, p := range pods.Items {
		if o := metav1.GetControllerOf(&p); o != nil && o.Kind == "ReplicaSet" {
			if d, ok := rsOwner[p.Namespace+"/"+o.Name]; ok {
				podsByDeploy[p.Namespace+"/"+d] = append(podsByDeploy[p.Namespace+"/"+d], p)
			}
		}
	}

	for _, d := range deps.Items {
		key := d.Namespace + "/" + d.Name
		w := Workload{Namespace: d.Namespace, Name: d.Name, Kind: "Deployment",
			Replicas: d.Status.Replicas, ReadyReplicas: d.Status.ReadyReplicas, UpdatedReplicas: d.Status.UpdatedReplicas,
			Generation: d.Generation, ObservedGen: d.Status.ObservedGeneration,
			Revision: d.Annotations["deployment.kubernetes.io/revision"],
			HPA:      hpaTargets[key], VPA: vpaTargets[key]}
		if d.Spec.Replicas != nil {
			w.Replicas = *d.Spec.Replicas
		}
		// current RS = the one owned by this deployment with matching revision annotation
		for k, rs := range rsByKey {
			if rsOwner[k] == d.Name && rs.Namespace == d.Namespace && rs.Annotations["deployment.kubernetes.io/revision"] == w.Revision {
				w.CurrentRS, w.RSCreated = rs.Name, rs.CreationTimestamp
			}
		}
		for _, ct := range d.Spec.Template.Spec.Containers {
			w.Containers = append(w.Containers, ContainerSpec{Name: ct.Name,
				CPURequest: ct.Resources.Requests.Cpu().MilliValue(), MemRequest: ct.Resources.Requests.Memory().Value(),
				CPULimit: ct.Resources.Limits.Cpu().MilliValue(), MemLimit: ct.Resources.Limits.Memory().Value()})
		}
		for _, p := range podsByDeploy[key] {
			w.Pods = append(w.Pods, p.Name)
			if w.QoS == "" {
				w.QoS = string(p.Status.QOSClass)
			}
			for _, cs := range p.Status.ContainerStatuses {
				if c := w.Container(cs.Name); c != nil {
					c.Restarts += cs.RestartCount
					if t := cs.LastTerminationState.Terminated; t != nil && c.LastTerminated == "" {
						c.LastTerminated = t.Reason
					}
				}
			}
		}
		sort.Strings(w.Pods)
		if excluded[d.Namespace] {
			inv.Excluded = append(inv.Excluded, w)
		} else {
			inv.Deployments = append(inv.Deployments, w)
		}
	}
	sts, err := c.K.AppsV1().StatefulSets("").List(ctx, metav1.ListOptions{})
	if err == nil {
		for _, s := range sts.Items {
			inv.Excluded = append(inv.Excluded, Workload{Namespace: s.Namespace, Name: s.Name, Kind: "StatefulSet"})
		}
	}
	dss, err := c.K.AppsV1().DaemonSets("").List(ctx, metav1.ListOptions{})
	if err == nil {
		for _, s := range dss.Items {
			inv.Excluded = append(inv.Excluded, Workload{Namespace: s.Namespace, Name: s.Name, Kind: "DaemonSet"})
		}
	}
	sort.Slice(inv.Deployments, func(i, j int) bool {
		return inv.Deployments[i].Namespace+inv.Deployments[i].Name < inv.Deployments[j].Namespace+inv.Deployments[j].Name
	})

	nodes, err := c.K.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	for _, n := range nodes.Items {
		node := Node{Name: n.Name, AllocCPUMilli: n.Status.Allocatable.Cpu().MilliValue(), AllocMemBytes: n.Status.Allocatable.Memory().Value()}
		for _, p := range pods.Items {
			if p.Spec.NodeName != n.Name || p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
				continue
			}
			for _, ct := range p.Spec.Containers {
				node.ReqCPUMilli += ct.Resources.Requests.Cpu().MilliValue()
				node.ReqMemBytes += ct.Resources.Requests.Memory().Value()
			}
		}
		inv.Nodes = append(inv.Nodes, node)
	}
	return inv, nil
}

var vpaGVR = schema.GroupVersionResource{Group: "autoscaling.k8s.io", Version: "v1", Resource: "verticalpodautoscalers"}

// vpaTargets returns an empty map when the VPA CRD is not installed.
func (c *Client) vpaTargets(ctx context.Context) map[string]bool {
	out := map[string]bool{}
	l, err := c.Dyn.Resource(vpaGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		return out
	}
	for _, v := range l.Items {
		ref, _, _ := unstructuredMap(v.Object, "spec", "targetRef")
		if ref["kind"] == "Deployment" {
			out[v.GetNamespace()+"/"+fmt.Sprint(ref["name"])] = true
		}
	}
	return out
}

func unstructuredMap(o map[string]any, path ...string) (map[string]any, bool, error) {
	cur := o
	for _, p := range path {
		n, ok := cur[p].(map[string]any)
		if !ok {
			return nil, false, nil
		}
		cur = n
	}
	return cur, true, nil
}

// LimitRangeCheck reports a violation if the proposed container request breaks a LimitRange
// min or maxLimitRequestRatio in the namespace.
func (c *Client) LimitRangeCheck(ctx context.Context, ns string, cpuReq, memReq, cpuLim, memLim int64) (string, error) {
	lrs, err := c.K.CoreV1().LimitRanges(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return "", err
	}
	for _, lr := range lrs.Items {
		for _, it := range lr.Spec.Limits {
			if it.Type != corev1.LimitTypeContainer {
				continue
			}
			if q, ok := it.Min[corev1.ResourceCPU]; ok && cpuReq < q.MilliValue() {
				return fmt.Sprintf("%s: cpu request %dm < min %s", lr.Name, cpuReq, q.String()), nil
			}
			if q, ok := it.Min[corev1.ResourceMemory]; ok && memReq < q.Value() {
				return fmt.Sprintf("%s: memory request below min %s", lr.Name, q.String()), nil
			}
			if q, ok := it.MaxLimitRequestRatio[corev1.ResourceCPU]; ok && cpuLim > 0 && cpuReq > 0 && float64(cpuLim)/float64(cpuReq) > q.AsApproximateFloat64() {
				return fmt.Sprintf("%s: cpu limit/request ratio exceeds %s", lr.Name, q.String()), nil
			}
			if q, ok := it.MaxLimitRequestRatio[corev1.ResourceMemory]; ok && memLim > 0 && memReq > 0 && float64(memLim)/float64(memReq) > q.AsApproximateFloat64() {
				return fmt.Sprintf("%s: memory limit/request ratio exceeds %s", lr.Name, q.String()), nil
			}
		}
	}
	return "", nil
}

// QuotaCheck: lowering requests cannot exceed a requests.* quota, but a quota that also constrains
// limits relative to requests is not modelled; we report only quotas that are already exhausted.
func (c *Client) QuotaCheck(ctx context.Context, ns string) (string, error) {
	qs, err := c.K.CoreV1().ResourceQuotas(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		return "", err
	}
	for _, q := range qs.Items {
		for r, hard := range q.Status.Hard {
			if used, ok := q.Status.Used[r]; ok && used.Cmp(hard) > 0 {
				return fmt.Sprintf("%s: %s used %s > hard %s", q.Name, r, used.String(), hard.String()), nil
			}
		}
	}
	return "", nil
}

func Itoa(i int64) string { return strconv.FormatInt(i, 10) }
