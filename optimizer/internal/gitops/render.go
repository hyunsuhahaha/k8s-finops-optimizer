package gitops

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"

	"sigs.k8s.io/yaml"
)

// RenderCheck runs `helm template` with the old and new values and verifies that the only
// differences are container resources.requests, and that the new requests equal `want`
// (container name -> requests). chartDir is a checked-out chart at the base revision.
func RenderCheck(ctx context.Context, helm, chartDir, release, namespace string, oldVals, newVals []byte, want map[string]Requests) error {
	before, err := render(ctx, helm, chartDir, release, namespace, oldVals)
	if err != nil {
		return fmt.Errorf("helm template (before): %w", err)
	}
	after, err := render(ctx, helm, chartDir, release, namespace, newVals)
	if err != nil {
		return fmt.Errorf("helm template (after): %w", err)
	}
	if len(before) != len(after) {
		return fmt.Errorf("manifest count changed: %d -> %d", len(before), len(after))
	}
	found := 0
	for i := range before {
		b, a := before[i], after[i]
		if b["kind"] == "Deployment" {
			got := containerRequests(a)
			for name, w := range want {
				g, ok := got[name]
				if !ok {
					return fmt.Errorf("container %q not found in rendered Deployment", name)
				}
				if (w.CPUMilli > 0 && g.CPUMilli != w.CPUMilli) || (w.MemBytes > 0 && g.MemBytes != w.MemBytes) {
					return fmt.Errorf("rendered requests for %q = %+v, want %+v", name, g, w)
				}
				found++
			}
			stripRequests(b)
			stripRequests(a)
		}
		if !reflect.DeepEqual(b, a) {
			return fmt.Errorf("unexpected change in %v/%v beyond resources.requests", a["kind"], meta(a, "name"))
		}
	}
	if found == 0 {
		return fmt.Errorf("no Deployment rendered")
	}
	return nil
}

func render(ctx context.Context, helm, chartDir, release, ns string, values []byte) ([]map[string]any, error) {
	f, err := os.CreateTemp("", "values-*.yaml")
	if err != nil {
		return nil, err
	}
	defer os.Remove(f.Name())
	f.Write(values)
	f.Close()
	var out, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, helm, "template", release, chartDir, "-n", ns, "-f", f.Name())
	cmd.Stdout, cmd.Stderr = &out, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%v: %s", err, strings.TrimSpace(stderr.String()))
	}
	var docs []map[string]any
	for _, d := range strings.Split(out.String(), "\n---") {
		if strings.TrimSpace(strings.TrimPrefix(d, "---")) == "" {
			continue
		}
		var m map[string]any
		if err := yaml.Unmarshal([]byte(d), &m); err != nil {
			return nil, err
		}
		if m != nil {
			docs = append(docs, m)
		}
	}
	return docs, nil
}

func containersOf(m map[string]any) []any {
	spec, _ := m["spec"].(map[string]any)
	tpl, _ := spec["template"].(map[string]any)
	ps, _ := tpl["spec"].(map[string]any)
	cs, _ := ps["containers"].([]any)
	return cs
}

func containerRequests(m map[string]any) map[string]Requests {
	out := map[string]Requests{}
	for _, c := range containersOf(m) {
		cm, _ := c.(map[string]any)
		res, _ := cm["resources"].(map[string]any)
		req, _ := res["requests"].(map[string]any)
		b, _ := yaml.Marshal(map[string]any{"r": req})
		r, _ := ReadRequests(b, "r")
		out[fmt.Sprint(cm["name"])] = r
	}
	return out
}

func stripRequests(m map[string]any) {
	for _, c := range containersOf(m) {
		cm, _ := c.(map[string]any)
		if res, ok := cm["resources"].(map[string]any); ok {
			delete(res, "requests")
		}
	}
}

func meta(m map[string]any, k string) any {
	md, _ := m["metadata"].(map[string]any)
	return md[k]
}

// ChartDir returns the chart directory inside an extracted repository tarball.
func ChartDir(repoRoot, chartPath string) string {
	return filepath.Join(repoRoot, filepath.FromSlash(chartPath))
}
