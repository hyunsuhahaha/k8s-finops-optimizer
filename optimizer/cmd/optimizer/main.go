// Command optimizer runs the API server (default) or the validation comparison:
//
//	optimizer -config config.yaml
//	optimizer -config config.yaml validate -ns workloads -deploy backend-api -pr 3 -before b.json -after a.json [-comment]
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/api"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/config"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/engine"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/gitops"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/kube"
	"github.com/hyunsuhahaha/k8s-finops-optimizer/optimizer/internal/metrics"
)

func main() {
	cfgPath := flag.String("config", "config.yaml", "config file")
	flag.Parse()
	cfg, err := config.Load(*cfgPath)
	if err != nil {
		log.Fatal(err)
	}
	if v := os.Getenv("PROMETHEUS_URL"); v != "" {
		cfg.PrometheusURL = v
	}
	kc, err := kube.New()
	if err != nil {
		log.Fatal(err)
	}
	gh := gitops.NewGitHub(cfg.GitHub.Owner, cfg.GitHub.Repo, cfg.GitHub.BaseBranch, os.Getenv(cfg.GitHub.TokenEnv))
	e := &engine.Engine{Cfg: cfg, Kube: kc, Prom: metrics.New(cfg.PrometheusURL), GH: gh, Now: time.Now}

	if flag.Arg(0) == "validate" {
		os.Exit(validate(e, flag.Args()[1:]))
	}
	if !gh.Configured() {
		log.Printf("warning: GitHub not configured (%s unset); PR features disabled", cfg.GitHub.TokenEnv)
	}
	go e.RunAutoValidation(context.Background())
	go e.RunRecheck(context.Background())
	log.Printf("listening on %s (demoMode=%v, prometheus=%s)", cfg.Listen, cfg.DemoMode, cfg.PrometheusURL)
	srv := &http.Server{Addr: cfg.Listen, Handler: (&api.Server{E: e}).Handler(), ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.ListenAndServe())
}

func validate(e *engine.Engine, args []string) int {
	fs := flag.NewFlagSet("validate", flag.ExitOnError)
	ns := fs.String("ns", "workloads", "namespace")
	deploy := fs.String("deploy", "", "deployment")
	container := fs.String("container", "app", "container")
	pr := fs.Int("pr", 0, "optimizer PR number to comment on")
	beforeF := fs.String("before", "", "k6 summary before")
	afterF := fs.String("after", "", "k6 summary after")
	comment := fs.Bool("comment", false, "post result as PR comment")
	fs.Parse(args)

	var before, after engine.LoadResult
	if err := readJSON(*beforeF, &before); err != nil {
		log.Fatal(err)
	}
	if err := readJSON(*afterF, &after); err != nil {
		log.Fatal(err)
	}
	ctx := context.Background()
	a, err := e.AnalyzeOne(ctx, *ns, *deploy)
	if err != nil {
		log.Fatal(err)
	}
	r := engine.Compare(ctx, e.Prom, e.Cfg.Validation, *ns, *deploy, a.Workload.CurrentRS, *container, before, after)
	r.PR = *pr
	md := r.Markdown()
	fmt.Println(md)
	if *comment && *pr > 0 {
		if err := e.GH.Comment(ctx, *pr, md); err != nil {
			log.Fatal(err)
		}
		fmt.Fprintf(os.Stderr, "posted validation result to PR #%d\n", *pr)
	}
	if !r.Passed {
		return 2
	}
	return 0
}

func readJSON(path string, v any) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, v)
}
