package engine

import (
	"context"
	"strings"
	"testing"
	"time"
)

// newOpenPRHarness: PR #1 (400m/128Mi -> 300m/96Mi) is still open; main and the cluster are at
// 400m/128Mi and the current ReplicaSet has been observed for 30 minutes.
func newOpenPRHarness(t *testing.T) *harness {
	t.Helper()
	h := newHarness(t)
	h.gh.mu.Lock()
	h.gh.files[valuesFile] = valuesYAML("400m", "128Mi")
	h.gh.prs[0].State, h.gh.prs[0].MergedAt = "open", nil
	h.gh.mu.Unlock()
	h.cluster.rollTo(t, "400m", "128Mi", 30*time.Minute)
	return h
}

func (h *harness) recheck(t *testing.T) []*RecheckResult {
	t.Helper()
	if err := h.e.recheckPass(context.Background()); err != nil {
		t.Fatal(err)
	}
	var out []*RecheckResult
	for _, b := range h.gh.bodies(1) {
		if r := lastRecheck([]string{b}); r != nil {
			out = append(out, r)
		}
	}
	return out
}

// Low usage keeps the PR quiet; a peak makes it stale (one comment, not one per poll);
// when usage drops again a single "supports again" comment follows. The PR is never touched.
func TestRecheckStaleThenOK(t *testing.T) {
	h := newOpenPRHarness(t)
	if rs := h.recheck(t); len(rs) != 0 {
		t.Fatalf("fresh PR with supporting evidence should get no comment, got %+v", rs)
	}

	h.prom.set(400, 40) // CPU P95 400m -> policy target ~480m > 300m in the PR
	rs := h.recheck(t)
	if len(rs) != 1 || rs[0].State != "stale" {
		t.Fatalf("want one stale recheck, got %+v", rs)
	}
	if !strings.Contains(strings.Join(rs[0].Reasons, "\n"), "app CPU: policy target is now") {
		t.Errorf("reason should name the CPU target: %q", rs[0].Reasons)
	}
	if rs := h.recheck(t); len(rs) != 1 {
		t.Fatalf("unchanged state must not comment again, got %d recheck comments", len(rs))
	}

	h.prom.set(50, 40)
	rs = h.recheck(t)
	if len(rs) != 2 || rs[1].State != "ok" {
		t.Fatalf("want stale then ok, got %+v", rs)
	}

	pr := h.gh.prs[0]
	if pr.State != "open" || pr.MergedAt != nil || len(h.gh.prs) != 1 || len(h.gh.branches) != 0 {
		t.Fatalf("recheck must not close, merge or open anything (state=%s, PRs=%d, branches=%d)", pr.State, len(h.gh.prs), len(h.gh.branches))
	}
}

// Memory evidence counts too.
func TestRecheckMemoryPeak(t *testing.T) {
	h := newOpenPRHarness(t)
	h.prom.set(50, 110) // max 110Mi x 1.25 > 96Mi in the PR
	rs := h.recheck(t)
	if len(rs) != 1 || rs[0].State != "stale" || !strings.Contains(strings.Join(rs[0].Reasons, "\n"), "app memory") {
		t.Fatalf("want stale on memory, got %+v", rs)
	}
}

// Someone changed the values in main after the PR was opened: the PR no longer applies cleanly.
func TestRecheckMainChanged(t *testing.T) {
	h := newOpenPRHarness(t)
	h.gh.mu.Lock()
	h.gh.files[valuesFile] = valuesYAML("500m", "128Mi")
	h.gh.mu.Unlock()
	rs := h.recheck(t)
	if len(rs) != 1 || rs[0].State != "stale" || !strings.Contains(strings.Join(rs[0].Reasons, "\n"), "main changed since this PR") {
		t.Fatalf("want stale because main moved, got %+v", rs)
	}
}

// A new revision without enough observation is "unknown": no verdict, no comment, even at high usage.
func TestRecheckShortWindowIsUnknown(t *testing.T) {
	h := newOpenPRHarness(t)
	h.cluster.rollTo(t, "400m", "128Mi", 2*time.Minute)
	h.prom.set(900, 200)
	r, err := h.e.Recheck(context.Background(), mustMeta(t, h))
	if err != nil {
		t.Fatal(err)
	}
	if r.State != "unknown" {
		t.Fatalf("want unknown on a 2-minute window, got %+v", r)
	}
	if rs := h.recheck(t); len(rs) != 0 {
		t.Fatalf("unknown must not comment, got %+v", rs)
	}
}

func mustMeta(t *testing.T, h *harness) *PRMeta {
	t.Helper()
	m, ok := ParseMeta(h.gh.prs[0].Body)
	if !ok {
		t.Fatal("PR #1 has no meta")
	}
	return m
}

// Still stale with worse numbers: the existing warning is rewritten in place (no second comment),
// keeping when it was first flagged; unchanged numbers cause no edit.
func TestRecheckUpdatesStaleCommentInPlace(t *testing.T) {
	h := newOpenPRHarness(t)
	h.prom.set(400, 40)
	first := h.recheck(t)
	if len(first) != 1 || first[0].State != "stale" {
		t.Fatalf("want stale, got %+v", first)
	}
	h.recheck(t) // same numbers
	if h.gh.edits != 0 {
		t.Fatalf("unchanged evidence must not edit the comment (%d edits)", h.gh.edits)
	}

	h.prom.set(700, 40)
	rs := h.recheck(t)
	if len(rs) != 1 || h.gh.edits != 1 {
		t.Fatalf("want the one warning edited in place, got %d recheck comments and %d edits", len(rs), h.gh.edits)
	}
	if strings.Join(rs[0].Reasons, "") == strings.Join(first[0].Reasons, "") {
		t.Fatalf("reasons were not updated: %q", rs[0].Reasons)
	}
	if !rs[0].Since.Equal(first[0].Since) || rs[0].Since.IsZero() {
		t.Fatalf("since must keep the first flag time: first %v, now %v", first[0].Since, rs[0].Since)
	}

	h.prom.set(50, 40) // recovery is still a new comment, so watchers are notified
	if rs := h.recheck(t); len(rs) != 2 || rs[1].State != "ok" {
		t.Fatalf("want a new ok comment after recovery, got %+v", rs)
	}
}
