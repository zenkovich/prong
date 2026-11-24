# The Windows icon from macos/Prong.icns, the macOS app's icon. That one is drawn on a 1024 px canvas with Apple's
# margins around the tile; a Windows icon fills its square, so the yellow tile is cut out of the margins and drawn
# in each size Windows asks for (16 to 256 px), every one a PNG inside the .ico. -Png also writes one plain PNG
# (assets/prong-icon.png, the icon in the tab bar of the Windows window).
# Usage: powershell -ExecutionPolicy Bypass -File windows\make-icon.ps1 -Icns macos\Prong.icns -Ico out.ico [-Png out.png] [-PngSize 64]
param([Parameter(Mandatory)][string]$Icns, [Parameter(Mandatory)][string]$Ico, [string]$Png = '', [int]$PngSize = 64)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

# the largest PNG in the .icns: chunks of [type, big-endian length, data] after an 8-byte header
$bytes = [IO.File]::ReadAllBytes((Resolve-Path $Icns))
function BE32([int]$o) { return ([int]$bytes[$o] -shl 24) -bor ([int]$bytes[$o + 1] -shl 16) -bor ([int]$bytes[$o + 2] -shl 8) -bor [int]$bytes[$o + 3] }
$at = -1; $length = 0; $widest = 0
for ($o = 8; $o + 8 -le $bytes.Length; ) {
  $len = BE32 ($o + 4)
  if ($len -le 8) { break }
  if ($bytes[$o + 8] -eq 0x89 -and $bytes[$o + 9] -eq 0x50) {
    $w = BE32 ($o + 8 + 16)
    if ($w -gt $widest) { $widest = $w; $at = $o + 8; $length = $len - 8 }
  }
  $o += $len
}
if ($at -lt 0) { throw "no PNG image in $Icns" }
$data = New-Object byte[] $length
[Array]::Copy($bytes, $at, $data, 0, $length)
$master = New-Object Drawing.Bitmap (New-Object IO.MemoryStream (, $data))

# the tile's edges, found on the middle row and column (it is symmetric); a pixel is the tile once it is opaque
$n = $master.Width
$mid = [int]($n / 2)
$left = 0; while ($left -lt $mid -and $master.GetPixel($left, $mid).A -lt 128) { $left++ }
$right = $n - 1; while ($right -gt $mid -and $master.GetPixel($right, $mid).A -lt 128) { $right-- }
$top = 0; while ($top -lt $mid -and $master.GetPixel($mid, $top).A -lt 128) { $top++ }
$bottom = $n - 1; while ($bottom -gt $mid -and $master.GetPixel($mid, $bottom).A -lt 128) { $bottom-- }
$side = [Math]::Max($right - $left, $bottom - $top) + 1
$pad = [int]($side * 0.02)
$crop = New-Object Drawing.Rectangle ([int](($left + $right) / 2 - $side / 2 - $pad)), ([int](($top + $bottom) / 2 - $side / 2 - $pad)), ($side + 2 * $pad), ($side + 2 * $pad)

function Draw([int]$size) {
  $bmp = New-Object Drawing.Bitmap $size, $size, ([Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.DrawImage($master, (New-Object Drawing.Rectangle 0, 0, $size, $size), $crop, [Drawing.GraphicsUnit]::Pixel)
  $g.Dispose()
  $ms = New-Object IO.MemoryStream
  $bmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return , $ms.ToArray()
}

# .ico: a 6-byte header, a 16-byte entry per image, then the images (PNG entries need Windows Vista or later)
$sizes = 16, 20, 24, 32, 40, 48, 64, 128, 256
$images = @($sizes | ForEach-Object { , (Draw $_) })
$out = New-Object IO.MemoryStream
$w = New-Object IO.BinaryWriter $out
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $s = $sizes[$i]
  $w.Write([byte]($(if ($s -ge 256) { 0 } else { $s }))); $w.Write([byte]($(if ($s -ge 256) { 0 } else { $s })))
  $w.Write([byte]0); $w.Write([byte]0); $w.Write([uint16]1); $w.Write([uint16]32)
  $w.Write([uint32]$images[$i].Length); $w.Write([uint32]$offset)
  $offset += $images[$i].Length
}
foreach ($img in $images) { $w.Write($img) }
$w.Flush()
[IO.File]::WriteAllBytes([IO.Path]::GetFullPath($Ico), $out.ToArray())
if ($Png) { [IO.File]::WriteAllBytes([IO.Path]::GetFullPath($Png), (Draw $PngSize)) }
$master.Dispose()
Write-Host ("{0}: {1} px, tile {2}x{2} of {3}" -f $Ico, ($sizes -join ', '), $side, $n)
