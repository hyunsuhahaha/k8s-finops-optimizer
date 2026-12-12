# Dot-source: . .\scripts\env.ps1
$root = Join-Path $env:LOCALAPPDATA 'finops-tools'
$node = (Get-ChildItem $root -Directory -Filter 'node-v*' | Select-Object -First 1).FullName
$env:PATH = "$root\bin;$root\go\bin;$node;$env:USERPROFILE\go\bin;$env:PATH"
$env:GOTOOLCHAIN = 'local'
