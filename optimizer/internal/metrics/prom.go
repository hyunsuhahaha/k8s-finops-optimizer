// Package metrics queries the Prometheus HTTP API. Results keep gaps as gaps: a missing sample is
// never turned into 0.
package metrics

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

type Client struct {
	BaseURL string
	HTTP    *http.Client
}

func New(base string) *Client {
	return &Client{BaseURL: base, HTTP: &http.Client{Timeout: 30 * time.Second}}
}

type Sample struct {
	T time.Time
	V float64
}

type Series struct {
	Labels  map[string]string
	Samples []Sample
}

type apiResp struct {
	Status    string `json:"status"`
	ErrorType string `json:"errorType"`
	Error     string `json:"error"`
	Data      struct {
		ResultType string `json:"resultType"`
		Result     []struct {
			Metric map[string]string `json:"metric"`
			Value  []any             `json:"value"`
			Values [][]any           `json:"values"`
		} `json:"result"`
	} `json:"data"`
}

func (c *Client) get(ctx context.Context, path string, q url.Values) (*apiResp, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+path+"?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("prometheus unreachable: %w", err)
	}
	defer resp.Body.Close()
	var r apiResp
	if err := json.NewDecoder(resp.Body).Decode(&r); err != nil {
		return nil, fmt.Errorf("prometheus decode (HTTP %d): %w", resp.StatusCode, err)
	}
	if r.Status != "success" {
		return nil, fmt.Errorf("prometheus %s: %s", r.ErrorType, r.Error)
	}
	return &r, nil
}

func parsePoint(p []any) (Sample, bool) {
	if len(p) != 2 {
		return Sample{}, false
	}
	ts, _ := p[0].(float64)
	s, _ := p[1].(string)
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return Sample{}, false
	}
	sec, frac := math.Modf(ts)
	return Sample{T: time.Unix(int64(sec), int64(frac*1e9)), V: v}, true
}

func (c *Client) Range(ctx context.Context, q string, start, end time.Time, step time.Duration) ([]Series, error) {
	r, err := c.get(ctx, "/api/v1/query_range", url.Values{
		"query": {q},
		"start": {strconv.FormatInt(start.Unix(), 10)},
		"end":   {strconv.FormatInt(end.Unix(), 10)},
		"step":  {strconv.FormatFloat(step.Seconds(), 'f', -1, 64)},
	})
	if err != nil {
		return nil, err
	}
	out := make([]Series, 0, len(r.Data.Result))
	for _, res := range r.Data.Result {
		s := Series{Labels: res.Metric}
		for _, p := range res.Values {
			if smp, ok := parsePoint(p); ok {
				s.Samples = append(s.Samples, smp)
			}
		}
		out = append(out, s)
	}
	return out, nil
}

func (c *Client) Instant(ctx context.Context, q string) ([]Series, error) {
	return c.InstantAt(ctx, q, time.Time{})
}

// InstantAt evaluates q at t (zero t = now).
func (c *Client) InstantAt(ctx context.Context, q string, t time.Time) ([]Series, error) {
	v := url.Values{"query": {q}}
	if !t.IsZero() {
		v.Set("time", strconv.FormatInt(t.Unix(), 10))
	}
	r, err := c.get(ctx, "/api/v1/query", v)
	if err != nil {
		return nil, err
	}
	out := make([]Series, 0, len(r.Data.Result))
	for _, res := range r.Data.Result {
		s := Series{Labels: res.Metric}
		if smp, ok := parsePoint(res.Value); ok {
			s.Samples = []Sample{smp}
		}
		out = append(out, s)
	}
	return out, nil
}

// Scalar returns the first value of an instant query; ok=false when the query returned no data,
// which callers must treat as "unknown", not 0.
func (c *Client) Scalar(ctx context.Context, q string) (float64, bool, error) {
	return c.ScalarAt(ctx, q, time.Time{})
}

func (c *Client) ScalarAt(ctx context.Context, q string, t time.Time) (float64, bool, error) {
	ss, err := c.InstantAt(ctx, q, t)
	if err != nil || len(ss) == 0 || len(ss[0].Samples) == 0 {
		return 0, false, err
	}
	return ss[0].Samples[0].V, true, nil
}

// Values flattens all samples of all series.
func Values(ss []Series, scale float64) []float64 {
	var out []float64
	for _, s := range ss {
		for _, p := range s.Samples {
			out = append(out, p.V*scale)
		}
	}
	return out
}

// Sel builds the selector used everywhere to restrict series to pods owned by one ReplicaSet
// (ownerReference-based via kube_pod_owner, never by pod-name pattern) and drop cgroup aggregates.
func Sel(ns, container string) string {
	return fmt.Sprintf(`namespace=%q,container=%q,image!=""`, ns, container)
}

func OwnedBy(ns, rs string) string {
	return fmt.Sprintf(`* on(namespace,pod) group_left() max by(namespace,pod)(kube_pod_owner{namespace=%q,owner_kind="ReplicaSet",owner_name=%q})`, ns, rs)
}

// Queries (per container of one ReplicaSet). `max by(pod)` deduplicates the same series scraped twice.
func CPUQuery(ns, rs, container string, rateWin time.Duration) string {
	return fmt.Sprintf(`(max by(namespace,pod)(rate(container_cpu_usage_seconds_total{%s}[%s])) * 1000) %s`,
		Sel(ns, container), promDur(rateWin), OwnedBy(ns, rs))
}

func MemQuery(ns, rs, container string) string {
	return fmt.Sprintf(`max by(namespace,pod)(container_memory_working_set_bytes{%s}) %s`, Sel(ns, container), OwnedBy(ns, rs))
}

func ThrottleQuery(ns, rs, container string, win time.Duration) string {
	return fmt.Sprintf(`sum(max by(namespace,pod)(increase(container_cpu_cfs_throttled_periods_total{%[1]s}[%[2]s])) %[3]s) / sum(max by(namespace,pod)(increase(container_cpu_cfs_periods_total{%[1]s}[%[2]s])) %[3]s)`,
		Sel(ns, container), promDur(win), OwnedBy(ns, rs))
}

func OOMQuery(ns, deployPodPrefixRS, container string, win time.Duration) string {
	return fmt.Sprintf(`max(max_over_time(kube_pod_container_status_last_terminated_reason{namespace=%q,container=%q,reason="OOMKilled"}[%s]) %s)`,
		ns, container, promDur(win), OwnedBy(ns, deployPodPrefixRS))
}

func RestartQuery(ns, rs, container string, win time.Duration) string {
	return fmt.Sprintf(`sum(increase(kube_pod_container_status_restarts_total{namespace=%q,container=%q}[%s]) %s)`,
		ns, container, promDur(win), OwnedBy(ns, rs))
}

func ReplicaChangesQuery(ns, deploy string, win time.Duration) string {
	return fmt.Sprintf(`changes(kube_deployment_spec_replicas{namespace=%q,deployment=%q}[%s])`, ns, deploy, promDur(win))
}

func promDur(d time.Duration) string {
	s := int64(d.Seconds())
	if s < 1 {
		s = 1
	}
	return strconv.FormatInt(s, 10) + "s"
}
