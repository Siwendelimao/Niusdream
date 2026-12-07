Add-Type -AssemblyName System.Drawing
$p = (Resolve-Path 'data/media/generated/blue-512.png').Path
$b = New-Object System.Drawing.Bitmap $p
$w = $b.Width; $h = $b.Height
$dict = @{}
for ($y = 0; $y -lt $h; $y += 2) {
  for ($x = 0; $x -lt $w; $x += 2) {
    $c = $b.GetPixel($x, $y)
    $k = "$($c.R),$($c.G),$($c.B)"
    if ($dict.ContainsKey($k)) { $dict[$k]++ } else { $dict[$k] = 1 }
  }
}
$b.Dispose()
Write-Output ("sampled px: " + (($w/2) * ($h/2)))
Write-Output ("distinct colors: " + $dict.Count)
$dict.GetEnumerator() | Sort-Object -Property Value -Descending | Select-Object -First 6 | ForEach-Object {
  Write-Output ("  RGB(" + $_.Key + ") x" + $_.Value)
}
