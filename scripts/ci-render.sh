#!/usr/bin/env bash
# Render every Argo CD Application that points at a chart in this repo, exactly as Argo CD would
# (chart path + valueFiles relative to it). Fails on any Helm error or empty Deployment requests.
set -euo pipefail
cd "$(dirname "$0")/.."
n=0
for app in deploy/apps/*.yaml; do
  chart=$(sed -n 's/^ *path: *\(deploy\/charts\/[^ ]*\).*/\1/p' "$app" | head -1)
  [ -z "$chart" ] && { echo "skip $app (external chart)"; continue; }
  name=$(sed -n 's/^ *releaseName: *\([^ ]*\).*/\1/p' "$app" | head -1)
  [ -z "$name" ] && name=$(basename "$app" .yaml)
  ns=$(sed -n 's/.*namespace: *\([a-z0-9-]*\) *}.*/\1/p' "$app" | head -1)
  args=()
  for vf in $(sed -n 's/^ *valueFiles: *\[\(.*\)\].*/\1/p' "$app" | tr ',' ' '); do
    args+=(-f "$chart/$vf")
  done
  out=$(helm template "$name" "$chart" --namespace "${ns:-default}" "${args[@]}")
  if ! grep -q "kind: Deployment" <<<"$out" || ! grep -q "requests:" <<<"$out"; then
    echo "FAIL $app: no Deployment with requests rendered"; exit 1
  fi
  echo "ok   $app -> $chart ${args[*]}"
  n=$((n+1))
done
echo "rendered $n applications"
