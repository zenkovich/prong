# Builds Prong for Windows, the counterpart of macos/build.sh: web UI (expo export) + git engine (compiled server +
# portable node) + Prong.exe, the window (WebView2, windows/Launcher.cs).
# Output: windows\build\Prong\ (a folder to copy anywhere; Prong.exe starts it).
# Usage: powershell -ExecutionPolicy Bypass -File windows\build.ps1 [-Run] [-Out <folder>]
param([switch]$Run, [string]$Out = '')
$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $PSScriptRoot
if (-not $Out) { $Out = Join-Path $PSScriptRoot 'build' }
$Out = [IO.Path]::GetFullPath($Out)
$App = Join-Path $Out 'Prong'

# the folder is replaced as a whole: a Prong started from it holds its files (and may be in the middle of git work)
$running = @(Get-Process Prong, node -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($App + '\', [StringComparison]::OrdinalIgnoreCase) })
if ($running.Count) { throw "Prong is running from $App; close its window first (or build elsewhere with -Out)" }
$Node = if ($env:PRONG_NODE_BIN) { $env:PRONG_NODE_BIN } else { Join-Path $PSScriptRoot 'vendor\node.exe' }
$WebView2 = Join-Path $PSScriptRoot 'vendor\webview2'
$Csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $Csc)) { $Csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }

if (-not (Test-Path $Node)) { throw "portable node not found at $Node; run windows\fetch-node.ps1 first" }
if (-not (Test-Path "$WebView2\Microsoft.Web.WebView2.Core.dll")) { throw "the WebView2 SDK was not found in $WebView2; run windows\fetch-webview2.ps1 first" }
if (-not (Test-Path (Join-Path $Root 'node_modules\expo'))) { throw 'dependencies are missing; run npm install in the project root' }
if (-not (Test-Path (Join-Path $Root 'server\node_modules\typescript'))) { throw 'engine dependencies are missing; run npm install in server\' }
if (-not (Test-Path $Csc)) { throw 'the C# compiler of .NET Framework 4 (csc.exe) was not found' }

function Step($name, [scriptblock]$body) {
  Write-Host "> $name"
  & $body
  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw "$name failed ($LASTEXITCODE)" }
}

# The build tools run on the portable node: the project needs Node ^20.19 or >= 22.12.
# The file icons (npm run icons) are not regenerated: their output is committed, and on a checkout with
# core.autocrlf the generator's LF line endings would only mark those files changed.
$Stage = Join-Path $Out 'engine'
Push-Location $Root
try {
  Step 'web build' {
    if (Test-Path "$Out\web") { Remove-Item -Recurse -Force "$Out\web" }
    $env:CI = '1'
    & $Node node_modules\expo\bin\cli export --platform web --output-dir "$Out\web"
  }
  Step 'engine build' {
    # Compiled from a copy with every link replaced by the file it points to: a link such as
    # server/src/types.ts -> ../../src/git/types.ts is a real link with core.symlinks=true (and Developer Mode),
    # and a text file holding its target without it (the default of Git for Windows).
    if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
    New-Item -ItemType Directory -Force $Stage | Out-Null
    Copy-Item -Recurse server\src "$Stage\src"
    foreach ($line in (git ls-files -s -- server/src)) {
      if ($line -match '^120000 \S+ \d+\t(.+)$') {
        $link = Join-Path $Root $Matches[1]
        $item = Get-Item $link -Force
        $rel = if ($item.LinkType) { @($item.Target)[0] } else { (Get-Content $link -Raw).Trim() }
        $target = if ([IO.Path]::IsPathRooted($rel)) { $rel } else { Join-Path (Split-Path $link) $rel }
        $copy = Join-Path $Stage ($Matches[1] -replace '^server/', '')
        Remove-Item $copy -Force -ErrorAction SilentlyContinue
        Copy-Item $target $copy
      }
    }
    $config = @{
      extends = "$Root\server\tsconfig.json" -replace '\\', '/'
      compilerOptions = @{ rootDir = '.'; outDir = 'dist'; typeRoots = @("$Root\server\node_modules\@types" -replace '\\', '/') }
      include = @('src')
    } | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText("$Stage\tsconfig.json", $config)
    # ES modules, as in server/package.json (otherwise the project root's package.json makes them CommonJS)
    [IO.File]::WriteAllText("$Stage\package.json", '{ "type": "module", "private": true }')
    & $Node server\node_modules\typescript\bin\tsc -p "$Stage\tsconfig.json"
  }
} finally {
  Pop-Location
}

Step 'bundle' {
  if (Test-Path $App) { Remove-Item -Recurse -Force $App }
  New-Item -ItemType Directory -Force "$App\bin", "$App\server" | Out-Null
  Copy-Item -Recurse "$Out\web" "$App\web"
  Copy-Item -Recurse "$Stage\dist\src" "$App\server\src"
  # no BOM: node reads package.json as plain UTF-8
  [IO.File]::WriteAllText("$App\server\package.json", "{ `"name`": `"prong-engine`", `"type`": `"module`", `"private`": true }`n")
  Copy-Item $Node "$App\bin\node.exe"

  # The UI talks to the page's own origin when a shell injects window.__PRONG_DESKTOP__ (Prong.exe does), otherwise
  # to 127.0.0.1:8790. Without the WebView2 Runtime Prong.exe opens the page in the browser, on whatever port was
  # free, so the page also names its own origin as the engine (window.__PRONG_SERVER__, src/git/GitClient.ts).
  $index = "$App\web\index.html"
  $html = [IO.File]::ReadAllText($index)
  $html = $html.Replace('<meta charset="utf-8" />', "<meta charset=`"utf-8`" />`n    <script>window.__PRONG_SERVER__ = location.origin;</script>")
  if ($html -notmatch '__PRONG_SERVER__') { throw "could not add the engine address to $index" }
  [IO.File]::WriteAllText($index, $html)

  # Prong's icon for the window and the taskbar instead of Expo's favicon
  & "$PSScriptRoot\make-icon.ps1" -Icns "$Root\macos\Prong.icns" -Ico "$Out\Prong.ico" | Out-Null
  Copy-Item "$Out\Prong.ico" "$App\web\favicon.ico" -Force
}

Step 'window' {
  # the WebView2 assemblies in bin\webview2 (Prong.exe loads them from there), with the loader for each processor
  New-Item -ItemType Directory -Force "$App\bin\webview2\x64", "$App\bin\webview2\arm64" | Out-Null
  Copy-Item "$WebView2\Microsoft.Web.WebView2.Core.dll", "$WebView2\Microsoft.Web.WebView2.WinForms.dll" "$App\bin\webview2"
  Copy-Item "$WebView2\x64\WebView2Loader.dll" "$App\bin\webview2\x64"
  Copy-Item "$WebView2\arm64\WebView2Loader.dll" "$App\bin\webview2\arm64"
  & $Csc /nologo /target:winexe /optimize+ /platform:anycpu "/win32icon:$Out\Prong.ico" "/out:$App\Prong.exe" `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll `
    "/r:$WebView2\Microsoft.Web.WebView2.Core.dll" "/r:$WebView2\Microsoft.Web.WebView2.WinForms.dll" `
    "$PSScriptRoot\Launcher.cs"
}

$size = (Get-ChildItem -Recurse -File $App | Measure-Object -Property Length -Sum).Sum / 1MB
Write-Host ("> built {0} ({1:N0} MB)" -f $App, $size)
if ($Run) { Start-Process "$App\Prong.exe" }
