package engine

// End-to-end test of automatic validation and the automatic revert PR, with every external
// system faked: GitHub (httptest REST server), Prometheus (httptest), Kubernetes (client-go
// fake clientset) and k6 (this test binary re-executed, printing queued K6_RESULT lines).
// Only Helm is real, because the revert PR is checked by rendering the actual testapp chart.

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynfake "k8s.io/client-go/dynamic/fake"
	k8sfake "k8s.io/client-go/kubernetes/fake"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/kube"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/metrics"
)

// ---------- fake k6 ----------

const fakeK6Env = "FINOPS_FAKE_K6_QUEUE"

// TestMain turns the test binary into a fake k6 when the engine executes it: it pops the first
// line of the queue file and prints it as the K6_RESULT line.
func TestMain(m *testing.M) {
	if q := os.Getenv(fakeK6Env); q != "" {
		b, err := os.ReadFile(q)
		lines := strings.SplitN(strings.TrimSpace(string(b)), "\n", 2)
		if err != nil || lines[0] == "" {
			fmt.Fprintln(os.Stderr, "fake k6: queue empty")
			os.Exit(1)
		}
		rest := ""
		if len(lines) == 2 {
			rest = lines[1]
		}
		_ = os.WriteFile(q, []byte(rest), 0o600)
		fmt.Println("K6_RESULT " + lines[0])
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func loadJSON(rate, tput, p95, errRate float64) string {
	now := time.Now()
	b, _ := json.Marshal(LoadResult{Label: "fake", RateRPS: rate, Duration: "60s", Start: now.Add(-time.Minute), End: now,
		Throughput: tput, P50: p95 / 3, P95: p95, P99: p95 * 1.3, ErrorRate: errRate, Requests: tput * 60})
	return string(b)
}

// ---------- fake GitHub ----------

type fakeGH struct {
	mu       sync.Mutex
	head     string
	files    map[string][]byte            // base branch
	branches map[string]map[string][]byte // branch -> changed files
	prs      []*gitops.PR
	comments map[int][]string
	chartTar []byte
	edits    int
}

func (f *fakeGH) addPR(title, ref, body string, merged bool) *gitops.PR {
	pr := &gitops.PR{Number: len(f.prs) + 1, Title: title, State: "open", Body: body, CreatedAt: time.Now()}
	pr.Head.Ref = ref
	if merged {
		t := time.Now().Add(-5 * time.Minute)
		pr.State, pr.MergedAt = "closed", &t
	}
	f.prs = append(f.prs, pr)
	return pr
}

func (f *fakeGH) bodies(n int) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.comments[n]...)
}

// Comment IDs are prNumber*1000 + index + 1, so PATCH /issues/comments/{id} finds its slot.
var (
	reEdit     = regexp.MustCompile(`^/issues/comments/(\d+)$`)
	rePulls    = regexp.MustCompile(`^/pulls/(\d+)$`)
	reComments = regexp.MustCompile(`^/issues/(\d+)/comments$`)
)

func (f *fakeGH) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := strings.TrimPrefix(r.URL.Path, "/repos/o/r")
	reply := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	var in map[string]any
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&in)
	}
	switch {
	case r.Method == "GET" && p == "/git/ref/heads/main":
		reply(map[string]any{"object": map[string]string{"sha": f.head}})
	case r.Method == "GET" && strings.HasPrefix(p, "/contents/"):
		c, ok := f.files[strings.TrimPrefix(p, "/contents/")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		reply(map[string]string{"content": base64.StdEncoding.EncodeToString(c), "sha": "blob-1"})
	case r.Method == "POST" && p == "/git/refs":
		f.branches[strings.TrimPrefix(in["ref"].(string), "refs/heads/")] = map[string][]byte{}
		w.WriteHeader(201)
	case r.Method == "DELETE" && strings.HasPrefix(p, "/git/refs/heads/"):
		delete(f.branches, strings.TrimPrefix(p, "/git/refs/heads/"))
		w.WriteHeader(204)
	case r.Method == "PUT" && strings.HasPrefix(p, "/contents/"):
		c, _ := base64.StdEncoding.DecodeString(in["content"].(string))
		f.branches[in["branch"].(string)][strings.TrimPrefix(p, "/contents/")] = c
		reply(map[string]any{})
	case r.Method == "POST" && p == "/pulls":
		pr := f.addPR(in["title"].(string), in["head"].(string), in["body"].(string), false)
		w.WriteHeader(201)
		reply(pr)
	case r.Method == "GET" && p == "/pulls":
		out := []*gitops.PR{}
		if r.URL.Query().Get("page") == "1" {
			for _, pr := range f.prs {
				if pr.State == r.URL.Query().Get("state") {
					out = append(out, pr)
				}
			}
		}
		reply(out)
	case r.Method == "GET" && rePulls.MatchString(p):
		n, _ := strconv.Atoi(rePulls.FindStringSubmatch(p)[1])
		if n < 1 || n > len(f.prs) {
			http.NotFound(w, r)
			return
		}
		reply(f.prs[n-1])
	case reComments.MatchString(p):
		n, _ := strconv.Atoi(reComments.FindStringSubmatch(p)[1])
		if r.Method == "POST" {
			f.comments[n] = append(f.comments[n], in["body"].(string))
			w.WriteHeader(201)
			return
		}
		out := []gitops.IssueComment{}
		for i, b := range f.comments[n] {
			out = append(out, gitops.IssueComment{ID: int64(n*1000 + i + 1), Body: b})
		}
		reply(out)
	case r.Method == "PATCH" && reEdit.MatchString(p):
		id, _ := strconv.Atoi(reEdit.FindStringSubmatch(p)[1])
		n, i := id/1000, id%1000-1
		if i < 0 || i >= len(f.comments[n]) {
			http.NotFound(w, r)
			return
		}
		f.comments[n][i] = in["body"].(string)
		f.edits++
		reply(map[string]any{})
	case r.Method == "GET" && strings.HasPrefix(p, "/tarball/"):
		_, _ = w.Write(f.chartTar)
	default:
		http.Error(w, "fake github: unhandled "+r.Method+" "+p, 500)
	}
}

// chartTarball packs the real testapp chart the way GitHub's tarball endpoint lays it out.
func chartTarball(t *testing.T) []byte {
	t.Helper()
	src := filepath.Join("..", "..", "..", "deploy", "charts", "testapp")
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	err := filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		name := "o-r-base1/deploy/charts/testapp/" + filepath.ToSlash(rel)
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(b)), Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		_, err = tw.Write(b)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	tw.Close()
	gz.Close()
	return buf.Bytes()
}

// ---------- fake Prometheus ----------
// Range queries return a flat CPU (millicores) / working-set (MiB) series at every step;
// scalar queries (restarts, OOM, throttling, replica changes) answer 0.

type fakePromState struct {
	mu      sync.Mutex
	cpuMill float64
	memMiB  float64
}

func (f *fakePromState) set(cpuMilli, memMiB float64) {
	f.mu.Lock()
	f.cpuMill, f.memMiB = cpuMilli, memMiB
	f.mu.Unlock()
}

func fakeProm(st *fakePromState) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.FormValue("query")
		if !strings.HasSuffix(r.URL.Path, "query_range") {
			fmt.Fprintf(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{},"value":[%d,"0"]}]}}`, time.Now().Unix())
			return
		}
		st.mu.Lock()
		v := st.cpuMill
		if strings.Contains(q, "memory_working_set") {
			v = st.memMiB * (1 << 20)
		}
		st.mu.Unlock()
		start, _ := strconv.ParseInt(r.FormValue("start"), 10, 64)
		end, _ := strconv.ParseInt(r.FormValue("end"), 10, 64)
		step, _ := strconv.ParseFloat(r.FormValue("step"), 64)
		var pts []string
		for t := start; t <= end; t += int64(step) {
			pts = append(pts, fmt.Sprintf(`[%d,"%g"]`, t, v))
		}
		fmt.Fprintf(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"pod":"checkout-api-0"},"values":[%s]}]}}`, strings.Join(pts, ","))
	}))
}

// ---------- fake Kubernetes ----------

type fakeCluster struct {
	k   *k8sfake.Clientset
	rev int
}

// rollTo simulates Argo CD syncing new requests: new generation, new ReplicaSet, rollout complete.
func (c *fakeCluster) rollTo(t *testing.T, cpu, mem string, age time.Duration) {
	t.Helper()
	ctx := context.Background()
	c.rev++
	rev := strconv.Itoa(c.rev)
	one := int32(1)
	res := corev1.ResourceRequirements{
		Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse(cpu), corev1.ResourceMemory: resource.MustParse(mem)},
		Limits:   corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1"), corev1.ResourceMemory: resource.MustParse("256Mi")},
	}
	d := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "checkout-api", Namespace: "workloads", UID: "dep-uid", Generation: int64(c.rev),
			Annotations: map[string]string{"deployment.kubernetes.io/revision": rev}},
		Spec: appsv1.DeploymentSpec{Replicas: &one, Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{
			Containers: []corev1.Container{{Name: "app", Resources: res}}}}},
		Status: appsv1.DeploymentStatus{ObservedGeneration: int64(c.rev), Replicas: 1, ReadyReplicas: 1, UpdatedReplicas: 1},
	}
	isCtl := true
	rs := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: "checkout-api-rs" + rev, Namespace: "workloads",
		CreationTimestamp: metav1.NewTime(time.Now().Add(-age)),
		Annotations:       map[string]string{"deployment.kubernetes.io/revision": rev},
		OwnerReferences:   []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "checkout-api", UID: "dep-uid", Controller: &isCtl}}}}
	if c.rev == 1 {
		if _, err := c.k.AppsV1().Deployments("workloads").Create(ctx, d, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	} else if _, err := c.k.AppsV1().Deployments("workloads").Update(ctx, d, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.k.AppsV1().ReplicaSets("workloads").Create(ctx, rs, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
}

// ---------- harness ----------

const valuesFile = "deploy/workloads/checkout-api/values.yaml"

func valuesYAML(cpu, mem string) []byte {
	return []byte(fmt.Sprintf("replicaCount: 1\nresources:\n  requests:\n    cpu: %s\n    memory: %s\n  limits:\n    cpu: 1000m\n    memory: 256Mi\n", cpu, mem))
}

type harness struct {
	e       *Engine
	gh      *fakeGH
	cluster *fakeCluster
	prom    *fakePromState
	queue   string
}

func newHarness(t *testing.T, k6Results ...string) *harness {
	t.Helper()
	gh := &fakeGH{head: "base1", files: map[string][]byte{valuesFile: valuesYAML("300m", "96Mi")},
		branches: map[string]map[string][]byte{}, comments: map[int][]string{}, chartTar: chartTarball(t)}
	ghs := httptest.NewServer(gh)
	t.Cleanup(ghs.Close)
	pst := &fakePromState{cpuMill: 50, memMiB: 40}
	prom := fakeProm(pst)
	t.Cleanup(prom.Close)

	queue := filepath.Join(t.TempDir(), "k6-queue")
	if err := os.WriteFile(queue, []byte(strings.Join(k6Results, "\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(fakeK6Env, queue)

	vpa := schema.GroupVersionResource{Group: "autoscaling.k8s.io", Version: "v1", Resource: "verticalpodautoscalers"}
	cluster := &fakeCluster{k: k8sfake.NewSimpleClientset()}
	dyn := dynfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{vpa: "VerticalPodAutoscalerList"})

	cfg := config.Default()
	cfg.HelmBinary = helmBinary(t)
	cfg.Policy.MinObservation = config.Duration{Duration: 10 * time.Minute}
	cfg.Policy.Step = config.Duration{Duration: time.Minute}
	cfg.Validation.MaxP95IncreaseRatio, cfg.Validation.MaxP95Ms = 1.5, 250
	cfg.Validation.Auto = config.AutoValidation{Enabled: true, AutoRevert: true, K6Binary: os.Args[0], Script: "unused.js",
		Interval: config.Duration{Duration: time.Second}, Lookback: config.Duration{Duration: 24 * time.Hour},
		Settle: config.Duration{Duration: time.Minute}, ConfirmDelay: config.Duration{Duration: 10 * time.Millisecond}}
	cfg.Workloads = []config.Workload{{Namespace: "workloads", Deployment: "checkout-api", ValuesFile: valuesFile,
		ChartPath: "deploy/charts/testapp", ReleaseName: "checkout-api", ArgoApp: "checkout-api",
		Containers: map[string]string{"app": "resources.requests"},
		LoadTest:   &config.LoadTest{RateRPS: 80, Duration: "60s", Warmup: "15s"}}}

	gc := gitops.NewGitHub("o", "r", "main", "test-token")
	gc.API = ghs.URL
	e := &Engine{Cfg: cfg, Kube: &kube.Client{K: cluster.k, Dyn: dyn}, Prom: metrics.New(prom.URL), GH: gc, Now: time.Now}

	// PR #1: merged optimize PR 400m/128Mi -> 300m/96Mi with a recorded baseline; Argo CD has synced it.
	meta := PRMeta{Kind: "optimize", Namespace: "workloads", Deployment: "checkout-api", ArgoApp: "checkout-api",
		ValuesFile: valuesFile, BaseSHA: "base0", Containers: map[string]ContainerChange{"app": {Path: "resources.requests",
			Before: gitops.Requests{CPUMilli: 400, MemBytes: 128 << 20}, After: gitops.Requests{CPUMilli: 300, MemBytes: 96 << 20}}}}
	mj, _ := json.Marshal(meta)
	gh.addPR("optimizer: rightsize workloads/checkout-api requests", BranchPrefix("workloads", "checkout-api")+"optimize-1",
		fmt.Sprintf("body\n\n<!-- %s %s -->\n", metaTag, mj), true)
	gh.comments[1] = []string{"## Baseline measured\n\n<!-- finops-baseline " + loadJSON(80, 80, 150, 0) + " -->"}
	cluster.rollTo(t, "300m", "96Mi", 5*time.Minute)
	return &harness{e: e, gh: gh, cluster: cluster, prom: pst, queue: queue}
}

// helmBinary finds helm; locally the test is skipped without it, in CI it must be there.
func helmBinary(t *testing.T) string {
	t.Helper()
	if h, err := exec.LookPath("helm"); err == nil {
		return h
	}
	if os.Getenv("CI") != "" {
		t.Fatal("helm not found on PATH (required in CI)")
	}
	t.Skip("helm not found on PATH")
	return ""
}

func (h *harness) pass(t *testing.T) {
	t.Helper()
	if err := h.e.autoPass(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) k6Left(t *testing.T) int {
	b, _ := os.ReadFile(h.queue)
	s := strings.TrimSpace(string(b))
	if s == "" {
		return 0
	}
	return len(strings.Split(s, "\n"))
}

func validationOf(t *testing.T, bodies []string) ValidationResult {
	t.Helper()
	for _, b := range bodies {
		if m := validationRe.FindStringSubmatch(b); m != nil {
			var v ValidationResult
			if err := json.Unmarshal([]byte(m[1]), &v); err != nil {
				t.Fatal(err)
			}
			return v
		}
	}
	t.Fatalf("no validation comment in %d comments", len(bodies))
	return ValidationResult{}
}

func countMatching(bodies []string, re *regexp.Regexp) int {
	n := 0
	for _, b := range bodies {
		if re.MatchString(b) {
			n++
		}
	}
	return n
}

// ---------- scenarios ----------

var (
	good = loadJSON(80, 80, 145, 0)
	bad  = loadJSON(80, 74, 5000, 0.46)
)

// The E6 path: two failed runs -> revert PR opened by the optimizer -> human merges -> recovery check.
func TestE2EFailureOpensRevertPRAndRecoveryIsChecked(t *testing.T) {
	h := newHarness(t, bad, bad, good)
	h.pass(t)

	v := validationOf(t, h.gh.bodies(1))
	if v.Passed {
		t.Fatal("validation passed, want failed")
	}
	if !strings.Contains(v.Note, "confirmed the failure") {
		t.Errorf("note does not mention the confirmation run: %q", v.Note)
	}
	if countMatching(h.gh.bodies(1), autoRevertRe) != 1 {
		t.Fatalf("want one autorevert comment on PR #1, got comments %q", h.gh.bodies(1))
	}

	// the revert PR restores exactly the "before" values, never merged by the optimizer
	if len(h.gh.prs) != 2 {
		t.Fatalf("want 2 PRs, got %d", len(h.gh.prs))
	}
	rev := h.gh.prs[1]
	if rev.State != "open" || rev.MergedAt != nil {
		t.Fatalf("revert PR must stay open for a human, got state=%s", rev.State)
	}
	rmeta, ok := ParseMeta(rev.Body)
	if !ok || rmeta.Kind != "revert" || rmeta.RevertOf != 1 {
		t.Fatalf("revert PR meta = %+v", rmeta)
	}
	got, err := gitops.ReadRequests(h.gh.branches[rev.Head.Ref][valuesFile], "resources.requests")
	if err != nil {
		t.Fatal(err)
	}
	if want := (gitops.Requests{CPUMilli: 400, MemBytes: 128 << 20}); got != want {
		t.Fatalf("revert branch requests = %+v, want %+v", got, want)
	}

	// polling again must not validate twice or open a second revert PR
	h.pass(t)
	if n := countMatching(h.gh.bodies(1), validationRe); n != 1 || len(h.gh.prs) != 2 {
		t.Fatalf("second pass changed state: %d validations, %d PRs", n, len(h.gh.prs))
	}

	// a human merges the revert; Argo CD syncs 400m/128Mi
	h.gh.mu.Lock()
	now := time.Now()
	rev.State, rev.MergedAt = "closed", &now
	h.gh.mu.Unlock()
	h.cluster.rollTo(t, "400m", "128Mi", 2*time.Minute)
	h.pass(t)

	rv := validationOf(t, h.gh.bodies(2))
	if !rv.Passed {
		t.Fatalf("recovery check failed: %+v", rv.Criteria)
	}
	if rv.Before.P95 != 150 || !strings.Contains(rv.Note, "Revert check") {
		t.Errorf("recovery check must compare with PR #1's baseline: before p95=%v note=%q", rv.Before.P95, rv.Note)
	}
	if len(h.gh.prs) != 2 || h.k6Left(t) != 0 {
		t.Fatalf("after recovery: %d PRs, %d k6 results unused", len(h.gh.prs), h.k6Left(t))
	}
}

// One bad run followed by a good one is a transient: no revert PR.
func TestE2ETransientFailureIsNotReverted(t *testing.T) {
	h := newHarness(t, bad, good)
	h.pass(t)
	v := validationOf(t, h.gh.bodies(1))
	if !v.Passed || !strings.Contains(v.Note, "transient") {
		t.Fatalf("want passed with a transient note, got passed=%v note=%q", v.Passed, v.Note)
	}
	if len(h.gh.prs) != 1 || countMatching(h.gh.bodies(1), autoRevertRe) != 0 {
		t.Fatalf("a transient failure must not open a revert PR (%d PRs)", len(h.gh.prs))
	}
}

// A healthy change is measured once and left alone.
func TestE2EPassingChangeRunsOnce(t *testing.T) {
	h := newHarness(t, good, bad)
	h.pass(t)
	if v := validationOf(t, h.gh.bodies(1)); !v.Passed {
		t.Fatalf("want passed, got %+v", v.Criteria)
	}
	if h.k6Left(t) != 1 || len(h.gh.prs) != 1 {
		t.Fatalf("passing change should run k6 once and open nothing (k6 left %d, PRs %d)", h.k6Left(t), len(h.gh.prs))
	}
}

// Nothing is measured until the live Deployment carries the PR's values and has settled.
func TestE2EWaitsForSyncAndSettle(t *testing.T) {
	h := newHarness(t, bad, bad)
	h.cluster.rollTo(t, "400m", "128Mi", 5*time.Minute) // Argo CD has not applied the PR yet
	h.pass(t)
	h.cluster.rollTo(t, "300m", "96Mi", 10*time.Second) // applied, but younger than settle (1m)
	h.pass(t)
	if n := countMatching(h.gh.bodies(1), validationRe); n != 0 || h.k6Left(t) != 2 {
		t.Fatalf("measured too early: %d validations, %d k6 results left", n, h.k6Left(t))
	}
}
