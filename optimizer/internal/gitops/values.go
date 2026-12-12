package gitops

import (
	"bytes"
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"
	"k8s.io/apimachinery/pkg/api/resource"
)

// Requests is what the optimizer reads/writes at a registered path, e.g. "resources.requests".
type Requests struct {
	CPUMilli int64
	MemBytes int64
}

func lookup(root *yaml.Node, path string) (*yaml.Node, error) {
	n := root
	if n.Kind == yaml.DocumentNode {
		n = n.Content[0]
	}
	for _, key := range strings.Split(path, ".") {
		if n.Kind != yaml.MappingNode {
			return nil, fmt.Errorf("path %q: %q is not a map", path, key)
		}
		var next *yaml.Node
		for i := 0; i+1 < len(n.Content); i += 2 {
			if n.Content[i].Value == key {
				next = n.Content[i+1]
			}
		}
		if next == nil {
			return nil, fmt.Errorf("path %q: key %q not found", path, key)
		}
		n = next
	}
	if n.Kind != yaml.MappingNode {
		return nil, fmt.Errorf("path %q is not a map", path)
	}
	return n, nil
}

func scalar(m *yaml.Node, key string) *yaml.Node {
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return m.Content[i+1]
		}
	}
	return nil
}

func ReadRequests(values []byte, path string) (Requests, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal(values, &doc); err != nil {
		return Requests{}, err
	}
	m, err := lookup(&doc, path)
	if err != nil {
		return Requests{}, err
	}
	var r Requests
	if n := scalar(m, "cpu"); n != nil {
		q, err := resource.ParseQuantity(n.Value)
		if err != nil {
			return r, fmt.Errorf("cpu %q: %w", n.Value, err)
		}
		r.CPUMilli = q.MilliValue()
	}
	if n := scalar(m, "memory"); n != nil {
		q, err := resource.ParseQuantity(n.Value)
		if err != nil {
			return r, fmt.Errorf("memory %q: %w", n.Value, err)
		}
		r.MemBytes = q.Value()
	}
	return r, nil
}

// WriteRequests edits only the cpu/memory scalars at path, keeping comments and key order.
// A zero value leaves that resource untouched.
func WriteRequests(values []byte, path string, r Requests) ([]byte, error) {
	var doc yaml.Node
	if err := yaml.Unmarshal(values, &doc); err != nil {
		return nil, err
	}
	m, err := lookup(&doc, path)
	if err != nil {
		return nil, err
	}
	set := func(key, val string) error {
		n := scalar(m, key)
		if n == nil {
			return fmt.Errorf("%s.%s not present; the optimizer only edits existing request values", path, key)
		}
		n.Value, n.Style, n.Tag = val, 0, "!!str"
		return nil
	}
	if r.CPUMilli > 0 {
		if err := set("cpu", FormatCPU(r.CPUMilli)); err != nil {
			return nil, err
		}
	}
	if r.MemBytes > 0 {
		if err := set("memory", FormatMem(r.MemBytes)); err != nil {
			return nil, err
		}
	}
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	if err := enc.Encode(&doc); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func FormatCPU(m int64) string { return fmt.Sprintf("%dm", m) }

// FormatMem uses Mi (values are already rounded to MiB steps).
func FormatMem(b int64) string { return fmt.Sprintf("%dMi", (b+(1<<20)-1)>>20) }
