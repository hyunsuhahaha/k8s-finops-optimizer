// Package api exposes the engine over HTTP and serves the built dashboard.
package api

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/engine"
)

type Server struct{ E *engine.Engine }

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/healthz", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) })
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, 200, map[string]any{"demoMode": s.E.Cfg.DemoMode, "policy": s.E.Cfg.Policy, "validation": s.E.Cfg.Validation,
			"workloads": s.E.Cfg.Workloads, "github": map[string]string{"owner": s.E.Cfg.GitHub.Owner, "repo": s.E.Cfg.GitHub.Repo, "base": s.E.Cfg.GitHub.BaseBranch}})
	})
	mux.HandleFunc("GET /api/overview", func(w http.ResponseWriter, r *http.Request) {
		o, err := s.E.Overview(r.Context())
		reply(w, o, err)
	})
	mux.HandleFunc("GET /api/workloads/{ns}/{name}", func(w http.ResponseWriter, r *http.Request) {
		a, err := s.E.AnalyzeOne(r.Context(), r.PathValue("ns"), r.PathValue("name"))
		if err != nil {
			reply(w, nil, err)
			return
		}
		ts, err := s.E.Series(r.Context(), a)
		reply(w, map[string]any{"analysis": a, "series": ts}, err)
	})
	mux.HandleFunc("POST /api/workloads/{ns}/{name}/optimize", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			GitRevision string `json:"gitRevision"`
		}
		json.NewDecoder(r.Body).Decode(&body)
		res, err := s.E.Optimize(r.Context(), r.PathValue("ns"), r.PathValue("name"), body.GitRevision)
		reply(w, res, err)
	})
	mux.HandleFunc("GET /api/prs", func(w http.ResponseWriter, r *http.Request) {
		prs, err := s.E.PRs(r.Context())
		reply(w, prs, err)
	})
	mux.HandleFunc("POST /api/prs/{n}/revert", func(w http.ResponseWriter, r *http.Request) {
		n, _ := strconv.Atoi(r.PathValue("n"))
		var body struct {
			Reason string `json:"reason"`
		}
		json.NewDecoder(r.Body).Decode(&body)
		if body.Reason == "" {
			body.Reason = "post-optimization validation failed"
		}
		res, err := s.E.Revert(r.Context(), n, body.Reason)
		reply(w, res, err)
	})
	if dir := s.E.Cfg.StaticDir; dir != "" {
		fs := http.FileServer(http.Dir(dir))
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if _, err := os.Stat(filepath.Join(dir, filepath.Clean(r.URL.Path))); err != nil {
				http.ServeFile(w, r, filepath.Join(dir, "index.html")) // SPA fallback
				return
			}
			fs.ServeHTTP(w, r)
		})
	}
	return logRequests(mux)
}

func reply(w http.ResponseWriter, v any, err error) {
	if err == nil {
		writeJSON(w, 200, v)
		return
	}
	code := 500
	switch {
	case errors.Is(err, engine.ErrBlocked):
		code = 422
	case errors.Is(err, engine.ErrStale), errors.Is(err, engine.ErrConflict):
		code = 409
	}
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func logRequests(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/healthz" {
			log.Printf("%s %s", r.Method, r.URL.Path) // never logs headers or bodies (tokens)
		}
		h.ServeHTTP(w, r)
	})
}
