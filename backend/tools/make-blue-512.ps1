Add-Type -AssemblyName System.Drawing

$src = (Resolve-Path 'data/media/generated/shot-1796465294933-azlk.png').Path
Write-Output ("src: " + $src)

$img = [System.Drawing.Image]::FromFile($src)
Write-Output ("size: " + $img.Width + "x" + $img.Height)

$pts = @(
  @([int]($img.Width/2), [int]($img.Height/2)),
  @(5, 5),
  @([int]($img.Width-6), [int]($img.Height-6)),
  @([int]($img.Width/4), [int]($img.Height*3/4))
)
foreach ($pt in $pts) {
  $c = $img.GetPixel($pt[0], $pt[1])
  Write-Output ("px(" + $pt[0] + "," + $pt[1] + ") = R" + $c.R + " G" + $c.G + " B" + $c.B)
}

$out = Join-Path (Split-Path $src -Parent) "blue-512.png"
$dst = New-Object System.Drawing.Bitmap 512, 512
$g = [System.Drawing.Graphics]::FromImage($dst)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
$g.DrawImage($img, 0, 0, 512, 512)
$g.Dispose()
$dst.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$dst.Dispose()
$img.Dispose()

$chk = [System.Drawing.Image]::FromFile($out)
Write-Output ("out: " + $out)
Write-Output ("out size: " + $chk.Width + "x" + $chk.Height)
$chk.Dispose()
