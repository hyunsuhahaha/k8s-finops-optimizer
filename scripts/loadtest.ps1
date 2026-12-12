# Runs the k6 profile as an in-cluster Job against a workload Service and saves the compact result.
# The optimizer itself never creates Jobs (read-only RBAC); this script runs with the operator's kubeconfig.
#   .\scripts\loadtest.ps1 -Workload backend-api -Label before -Rate 100 -Duration 2m
param(
  [Parameter(Mandatory)] [string]$Workload,
  [Parameter(Mandatory)] [string]$Label,
  [string]$Namespace = 'workloads',
  [int]$Rate = 100,
  [string]$Duration = '2m',
  [string]$Warmup = '30s',
  [string]$K6Image = 'grafana/k6:2.4.0',
  # keep the load generator off the node under test so it does not compete for CPU
  [string]$K6Node = 'k3d-finops-server-0'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$job = "k6-$Workload-$Label".ToLower()
$outDir = Join-Path $root "results\$Workload"
New-Item -ItemType Directory -Force $outDir | Out-Null

# never run against a rollout in progress
kubectl -n $Namespace rollout status deploy/$Workload --timeout=300s | Out-Null
$req = kubectl -n $Namespace get deploy $Workload -o jsonpath='{.spec.template.spec.containers[0].resources.requests.cpu} {.spec.template.spec.containers[0].resources.requests.memory}'
$cpuReq, $memReq = $req -split ' '

kubectl -n $Namespace create configmap k6-script --from-file=script.js="$root\loadtest\k6\script.js" --dry-run=client -o yaml | kubectl apply -f - | Out-Null
kubectl -n $Namespace delete job $job --ignore-not-found | Out-Null
@"
apiVersion: batch/v1
kind: Job
metadata:
  name: $job
  labels: { app.kubernetes.io/part-of: finops-validation }
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 3600
  template:
    spec:
      restartPolicy: Never
      nodeSelector: { kubernetes.io/hostname: $K6Node }
      containers:
        - name: k6
          image: $K6Image
          args: ["run", "--quiet", "/scripts/script.js"]
          env:
            - { name: TARGET, value: "http://$Workload.$Namespace.svc.cluster.local/" }
            - { name: RATE, value: "$Rate" }
            - { name: DURATION, value: "$Duration" }
            - { name: WARMUP, value: "$Warmup" }
            - { name: LABEL, value: "$Label" }
          resources:
            requests: { cpu: 500m, memory: 256Mi }
          volumeMounts: [{ name: s, mountPath: /scripts }]
      volumes: [{ name: s, configMap: { name: k6-script } }]
"@ | kubectl -n $Namespace apply -f - | Out-Null

Write-Host "k6 job $job running ($Rate rps, $Warmup warm-up + $Duration) against $Workload ($cpuReq/$memReq)..."
kubectl -n $Namespace wait --for=condition=complete job/$job --timeout=900s | Out-Null
$line = kubectl -n $Namespace logs job/$job | Select-String '^K6_RESULT ' | Select-Object -Last 1
if (-not $line) { throw "no K6_RESULT in job logs" }
$res = ($line.Line -replace '^K6_RESULT ', '') | ConvertFrom-Json
$res | Add-Member cpuRequest $cpuReq
$res | Add-Member memRequest $memReq
$file = Join-Path $outDir ("{0}-{1}.json" -f $Label, (Get-Date -Format 'yyyyMMdd-HHmmss'))
$res | ConvertTo-Json -Compress | Out-File -Encoding ascii $file
Write-Host ("saved {0}: {1:N1} rps, p95 {2:N1}ms, errors {3:P3}" -f $file, $res.throughputRps, $res.p95Ms, $res.errorRate)
$file
