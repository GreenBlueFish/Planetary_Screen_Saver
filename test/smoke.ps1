# Runs the built screen saver in each mode on a real Windows desktop and saves screenshots to shots/.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class U { [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); }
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
Check ((Get-Content $log -Raw) -match 'picture is showing') 'it sees its own picture'
Check ((Get-Content $log -Raw) -match '"frames":[1-9]') 'the page reports back to the log'
[U]::keybd_event(0x20, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 120; [U]::keybd_event(0x20, 0, 2, [UIntPtr]::Zero)
Check ($p.WaitForExit(4000)) 'a key press closes it'
if (-not $p.HasExited) { $p.Kill() }

$p = Run '/s'; Start-Sleep 8; [U]::SetCursorPos(303, 302) | Out-Null; Start-Sleep 1
Check (-not $p.HasExited) 'a tiny mouse nudge does not close it'
[U]::SetCursorPos(500, 420) | Out-Null
Check ($p.WaitForExit(4000)) 'moving the mouse closes it'
if (-not $p.HasExited) { $p.Kill() }

# Pretend the screen stays black: it should work through the display modes and still be running at the end.
$env:PLANETARY_TEST_BLACK = '1'; $p = Run '/s'; Start-Sleep 65; $env:PLANETARY_TEST_BLACK = $null
$tail = (Get-Content $log -Raw); Check ($tail -match 'still black \(brightness 0\) with display mode 0' -and $tail -match 'still black \(brightness 0\) with display mode 2') 'a black screen makes it try the other display modes'
Check (@(Get-Process PlanetarySim* -ErrorAction SilentlyContinue).Count -eq 1) 'exactly one copy is left running'
Shot 'fallback' | Out-Null
[U]::keybd_event(0x20, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 120; [U]::keybd_event(0x20, 0, 2, [UIntPtr]::Zero); Start-Sleep 3
Check (@(Get-Process PlanetarySim* -ErrorAction SilentlyContinue).Count -eq 0) 'a key press still closes it'

# The real Windows dialog, opened the way right-click > Install does it.
function Previews { @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'PlanetarySim*' -and $_.CommandLine -match '/p' }) }
$dlg = Start-Process rundll32.exe -ArgumentList "desk.cpl,InstallScreenSaver $exe" -PassThru; Start-Sleep 30
Previews | ForEach-Object { Write-Host "dialog started: $($_.CommandLine)" }
Get-Process | Where-Object MainWindowTitle | ForEach-Object { Write-Host "window: $($_.ProcessName) '$($_.MainWindowTitle)'" }
Check ((Previews).Count -ge 1) 'Windows starts the preview'
Shot 'preview' | Out-Null
$h = [U]::FindWindow([NullString]::Value, 'Screen Saver Settings'); Write-Host "dialog window $h, launcher exited: $($dlg.HasExited)"
[U]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null; Start-Sleep 4 # WM_CLOSE, like clicking the X
Check ([U]::FindWindow([NullString]::Value, 'Screen Saver Settings') -eq [IntPtr]::Zero) 'the dialog closes'
Check ((Previews).Count -eq 0) 'the preview closes with the dialog'
Get-Process PlanetarySim* -ErrorAction SilentlyContinue | Stop-Process -Force

$p = Run '/c'; Start-Sleep 10
Check (-not $p.HasExited) 'settings window opens'
Shot 'settings' | Out-Null
$p.CloseMainWindow() | Out-Null
Check ($p.WaitForExit(5000)) 'settings window closes'
if (-not $p.HasExited) { $p.Kill() }

if (Test-Path $log) { Write-Host '--- log'; Get-Content $log }
if ($env:PRINT_SHOTS -eq 'true') { # one combined image; read it from the raw job log
  $all = New-Object System.Drawing.Bitmap 2400, 640; $g = [System.Drawing.Graphics]::FromImage($all); $x = 0
  foreach ($n in 'fullscreen', 'preview', 'settings') { $src = [System.Drawing.Image]::FromFile("$PWD\shots\$n.png"); $g.DrawImage($src, $x, 0, 800, [int](800 * $src.Height / $src.Width)); $src.Dispose(); $x += 800 }
  $ms = New-Object System.IO.MemoryStream; $all.Save($ms, [System.Drawing.Imaging.ImageFormat]::Jpeg); Write-Host "SHOT all $([Convert]::ToBase64String($ms.ToArray()))"
}
if ($fails.Count) { throw "$($fails.Count) check(s) failed" }
