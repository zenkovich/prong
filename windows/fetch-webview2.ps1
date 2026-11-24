# Downloads the WebView2 SDK (Microsoft.Web.WebView2 from NuGet) that Prong.exe is built against: the .NET
# Framework assemblies and WebView2Loader.dll. The browser engine itself is the WebView2 Runtime that Windows 11
# ships (and Windows 10 gets with Edge); it is not bundled.
# Usage: powershell -ExecutionPolicy Bypass -File windows\fetch-webview2.ps1 [-Version 1.0.4314.35]
param([string]$Version = '')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Dest = Join-Path $PSScriptRoot 'vendor\webview2'
$id = 'microsoft.web.webview2'
if (-not $Version) {
  $index = Invoke-RestMethod "https://api.nuget.org/v3-flatcontainer/$id/index.json"
  $Version = @($index.versions | Where-Object { $_ -notmatch '-' })[-1]
}
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("prong-webview2-" + [guid]::NewGuid())
New-Item -ItemType Directory $tmp | Out-Null
try {
  Write-Host "> downloading Microsoft.Web.WebView2 $Version"
  $pkg = Join-Path $tmp 'webview2.zip'
  Invoke-WebRequest "https://api.nuget.org/v3-flatcontainer/$id/$Version/$id.$Version.nupkg" -OutFile $pkg -UseBasicParsing

  # the package hash NuGet's catalog lists for this version
  $leaf = Invoke-RestMethod "https://api.nuget.org/v3/registration5-semver1/$id/$Version.json"
  $entry = Invoke-RestMethod $leaf.catalogEntry
  if ($entry.packageHashAlgorithm -ne 'SHA512') { throw "unexpected hash algorithm $($entry.packageHashAlgorithm)" }
  $sha = [Security.Cryptography.SHA512]::Create()
  $stream = [IO.File]::OpenRead($pkg)
  try { $got = [Convert]::ToBase64String($sha.ComputeHash($stream)) } finally { $stream.Dispose() }
  if ($got -ne $entry.packageHash) { throw 'the package does not match the hash in the NuGet catalog' }

  Expand-Archive $pkg (Join-Path $tmp 'pkg')
  $lib = Get-ChildItem (Join-Path $tmp 'pkg\lib') -Directory | Where-Object { $_.Name -match '^net4\d+$' } | Sort-Object Name | Select-Object -Last 1
  if (-not $lib) { throw 'no .NET Framework assemblies in the package' }
  if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
  New-Item -ItemType Directory -Force "$Dest\x64", "$Dest\arm64" | Out-Null
  Copy-Item "$($lib.FullName)\Microsoft.Web.WebView2.Core.dll", "$($lib.FullName)\Microsoft.Web.WebView2.WinForms.dll" $Dest
  Copy-Item (Join-Path $tmp 'pkg\runtimes\win-x64\native\WebView2Loader.dll') "$Dest\x64"
  Copy-Item (Join-Path $tmp 'pkg\runtimes\win-arm64\native\WebView2Loader.dll') "$Dest\arm64"
  Copy-Item (Join-Path $tmp 'pkg\LICENSE.txt') $Dest -ErrorAction SilentlyContinue
  Set-Content (Join-Path $Dest 'version') $Version
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
Get-ChildItem -Recurse -File $Dest | ForEach-Object { $_.FullName.Substring($Dest.Length + 1) }
