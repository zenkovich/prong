# Downloads the official portable Node.js (LTS 22) used inside the Windows build of Prong, like macos/fetch-node.sh.
# node.exe is self-contained, so it is the only file kept.
# Usage: powershell -ExecutionPolicy Bypass -File windows\fetch-node.ps1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Dest = Join-Path $PSScriptRoot 'vendor'
New-Item -ItemType Directory -Force $Dest | Out-Null

# PowerShell 5.1 passes a JSON array down the pipeline as one object; a variable makes it enumerate
$index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
$ver = ($index | Where-Object { $_.version -like 'v22.*' -and $_.lts } | Select-Object -First 1).version
if (-not $ver) { throw 'no Node 22 LTS release found in https://nodejs.org/dist/index.json' }
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$name = "node-$ver-win-$arch"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("prong-node-" + [guid]::NewGuid())
New-Item -ItemType Directory $tmp | Out-Null
try {
  Write-Host "> downloading node $ver (win-$arch)"
  Invoke-WebRequest "https://nodejs.org/dist/$ver/$name.zip" -OutFile "$tmp\$name.zip" -UseBasicParsing
  $sums = (Invoke-WebRequest "https://nodejs.org/dist/$ver/SHASUMS256.txt" -UseBasicParsing).Content
  $want = ($sums -split "`n" | Where-Object { $_ -match "\s$([regex]::Escape("$name.zip"))$" }) -replace '\s.*$', ''
  $got = (Get-FileHash "$tmp\$name.zip" -Algorithm SHA256).Hash.ToLower()
  if (-not $want -or $got -ne $want.Trim().ToLower()) { throw "checksum mismatch for $name.zip" }
  Expand-Archive "$tmp\$name.zip" $tmp
  Copy-Item "$tmp\$name\node.exe" (Join-Path $Dest 'node.exe') -Force
  Set-Content (Join-Path $Dest 'node.version') $ver
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
& (Join-Path $Dest 'node.exe') -v
