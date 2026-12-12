package kube

import (
	"context"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

var appGVR = schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}

type ArgoStatus struct {
	App      string `json:"app"`
	Sync     string `json:"sync"`
	Health   string `json:"health"`
	Revision string `json:"revision"`
	Error    string `json:"error,omitempty"`
}

// ArgoApp reads an Application's sync/health status (read-only; no Argo CD API token needed).
func (c *Client) ArgoApp(ctx context.Context, ns, name string) ArgoStatus {
	s := ArgoStatus{App: name}
	u, err := c.Dyn.Resource(appGVR).Namespace(ns).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		s.Error = err.Error()
		return s
	}
	s.Sync, _, _ = unstructured.NestedString(u.Object, "status", "sync", "status")
	s.Revision, _, _ = unstructured.NestedString(u.Object, "status", "sync", "revision")
	s.Health, _, _ = unstructured.NestedString(u.Object, "status", "health", "status")
	return s
}
