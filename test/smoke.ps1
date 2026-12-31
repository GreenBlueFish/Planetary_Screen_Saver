# Runs the built screen saver in each mode on a real Windows desktop and saves screenshots to shots/.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class U { [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); }
'@
New-Item -ItemType Directory -Force shots | Out-Null
$exe = (Resolve-Path PlanetarySim.scr).Path
$log = "$env:LOCALAPPDATA\PlanetaryScreenSaver\log.txt"
$fails = @()
function Shot($name) {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save("$PWD\shots\$name.png"); $g.Dispose()
  $colors = @{}; for ($x = 0; $x -lt $b.Width; $x += 17) { for ($y = 0; $y -lt $b.Height; $y += 13) { $colors[$bmp.GetPixel($x, $y).ToArgb()] = 1 } }
  $bmp.Dispose(); Write-Host "$name`: $($colors.Count) distinct colors"; return $colors.Count
}
function Run($a) {
  $i = New-Object System.Diagnostics.ProcessStartInfo $exe, $a; $i.UseShellExecute = $false
  return [System.Diagnostics.Process]::Start($i)
}
function Check($ok, $what) { if ($ok) { Write-Host "PASS $what" } else { Write-Host "FAIL $what"; $script:fails += $what } }

[U]::SetCursorPos(300, 300) | Out-Null
$p = Run '/s'; Start-Sleep 25
Check (-not $p.HasExited) 'full screen keeps running'
Check ((Shot 'fullscreen') -gt 60) 'full screen draws the simulation'
[U]::keybd_event(0x20, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 120; [U]::keybd_event(0x20, 0, 2, [UIntPtr]::Zero)
Check ($p.WaitForExit(4000)) 'a key press closes it'
if (-not $p.HasExited) { $p.Kill() }

$p = Run '/s'; Start-Sleep 8; [U]::SetCursorPos(303, 302) | Out-Null; Start-Sleep 1
Check (-not $p.HasExited) 'a tiny mouse nudge does not close it'
[U]::SetCursorPos(500, 420) | Out-Null
Check ($p.WaitForExit(4000)) 'moving the mouse closes it'
if (-not $p.HasExited) { $p.Kill() }

$form = New-Object System.Windows.Forms.Form; $form.Text = 'Fake Windows dialog'; $form.Width = 420; $form.Height = 320; $form.TopMost = $true; $form.Show()
$p = Run "/p $($form.Handle)"
for ($i = 0; $i -lt 200; $i++) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
Check (-not $p.HasExited) 'preview keeps running'
Shot 'preview' | Out-Null
$form.Close(); $form.Dispose()
Check ($p.WaitForExit(5000)) 'preview closes with the dialog'
if (-not $p.HasExited) { $p.Kill() }

$p = Run '/c'; Start-Sleep 10
Check (-not $p.HasExited) 'settings window opens'
Shot 'settings' | Out-Null
$p.CloseMainWindow() | Out-Null
Check ($p.WaitForExit(5000)) 'settings window closes'
if (-not $p.HasExited) { $p.Kill() }

if (Test-Path $log) { Write-Host '--- log'; Get-Content $log }
if ($env:PRINT_SHOTS -eq 'true') { # one combined image, since the log drops all but the first very long line
  $all = New-Object System.Drawing.Bitmap 1500, 400; $g = [System.Drawing.Graphics]::FromImage($all); $x = 0
  foreach ($n in 'fullscreen', 'preview', 'settings') { $src = [System.Drawing.Image]::FromFile("$PWD\shots\$n.png"); $g.DrawImage($src, $x, 0, 500, [int](500 * $src.Height / $src.Width)); $src.Dispose(); $x += 500 }
  $ms = New-Object System.IO.MemoryStream; $all.Save($ms, [System.Drawing.Imaging.ImageFormat]::Jpeg); Write-Host "SHOT all $([Convert]::ToBase64String($ms.ToArray()))"
}
if ($fails.Count) { throw "$($fails.Count) check(s) failed" }
