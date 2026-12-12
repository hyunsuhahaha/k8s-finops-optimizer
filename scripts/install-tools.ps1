# Installs portable (no admin) toolchain into $env:LOCALAPPDATA\finops-tools from official release sources.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Join-Path $env:LOCALAPPDATA 'finops-tools'
$bin = Join-Path $root 'bin'
New-Item -ItemType Directory -Force $bin | Out-Null
$tmp = Join-Path $root 'dl'
New-Item -ItemType Directory -Force $tmp | Out-Null

function Get-Zip($url, $dest) {
  $f = Join-Path $tmp ([IO.Path]::GetFileName($url))
  if (-not (Test-Path $f)) { Invoke-WebRequest $url -OutFile $f }
  Expand-Archive $f -DestinationPath $dest -Force
}
function Latest-GH($repo) { (Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest").tag_name }

if (-not (Test-Path "$root\go\bin\go.exe")) {
  $v = ((Invoke-RestMethod 'https://go.dev/dl/?mode=json') | Where-Object stable | Select-Object -First 1).version
  Get-Zip "https://go.dev/dl/$v.windows-amd64.zip" $root
  "go $v"
}
if (-not (Get-ChildItem $root -Directory -Filter 'node-v*' -ErrorAction SilentlyContinue)) {
  $v = ((Invoke-RestMethod 'https://nodejs.org/dist/index.json') | Where-Object { $_.lts } | Select-Object -First 1).version
  Get-Zip "https://nodejs.org/dist/$v/node-$v-win-x64.zip" $root
  "node $v"
}
if (-not (Test-Path "$bin\helm.exe")) {
  $v = Latest-GH 'helm/helm'
  Get-Zip "https://get.helm.sh/helm-$v-windows-amd64.zip" "$tmp\helm"
  Copy-Item "$tmp\helm\windows-amd64\helm.exe" $bin
  "helm $v"
}
if (-not (Test-Path "$bin\terraform.exe")) {
  $v = (Invoke-RestMethod 'https://checkpoint-api.hashicorp.com/v1/check/terraform').current_version
  Get-Zip "https://releases.hashicorp.com/terraform/$v/terraform_${v}_windows_amd64.zip" $bin
  "terraform $v"
}
if (-not (Test-Path "$bin\k3d.exe")) {
  $v = Latest-GH 'k3d-io/k3d'
  Invoke-WebRequest "https://github.com/k3d-io/k3d/releases/download/$v/k3d-windows-amd64.exe" -OutFile "$bin\k3d.exe"
  "k3d $v"
}
if (-not (Test-Path "$bin\k6.exe")) {
  $v = Latest-GH 'grafana/k6'
  Get-Zip "https://github.com/grafana/k6/releases/download/$v/k6-$v-windows-amd64.zip" "$tmp\k6"
  Copy-Item (Get-ChildItem "$tmp\k6" -Recurse -Filter k6.exe | Select-Object -First 1).FullName $bin
  "k6 $v"
}
"done"
