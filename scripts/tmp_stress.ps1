param([string]$Setup, [string]$Mode, [int]$Rounds)
. "$PSScriptRoot/windows_installer_checks.ps1"
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class Probe {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string n, uint access, uint share, IntPtr s, uint disp, uint flags, IntPtr t);
  static int Try(string p, uint access, uint share) { using (var h = CreateFileW(p, access, share, IntPtr.Zero, 3, 0, IntPtr.Zero)) return h.IsInvalid ? Marshal.GetLastWin32Error() : 0; }
  // D = opening for delete fails (what DeleteFile meets), X = someone has it open at all
  public static string[] Run(string[] files, int ms, Func<string,string[]> find) {
    var hits = new Dictionary<string,int[]>(); var who = new Dictionary<string,string>(); var t = Stopwatch.StartNew();
    while (t.ElapsedMilliseconds < ms) foreach (var f in files) {
      int d = Try(f, 0x00010000, 7), x = d == 0 ? Try(f, 0x80000000, 0) : d;
      if (d == 0 && x == 0) continue;
      int now = (int)t.ElapsedMilliseconds; string k = f + (d != 0 ? " D" + d : " X" + x);
      if (!hits.ContainsKey(k)) { hits[k] = new[] { now, now, 0 }; who[k] = string.Join(",", find(f)); }
      hits[k][1] = now; hits[k][2]++;
    }
    var r = new List<string>(); foreach (var k in hits.Keys) r.Add(k + " first=" + hits[k][0] + "ms last=" + hits[k][1] + "ms n=" + hits[k][2] + " by=[" + who[k] + "]");
    return r.ToArray();
  }
}
'@
$find = [Delegate]::CreateDelegate([Func[string, string[]]], [FileHolders].GetMethod('Find'))
$base = "$env:RUNNER_TEMP\MacVector-stress"
function Install($app) {
  $p = Start-Process $Setup -ArgumentList '/S', '/currentuser', "/D=$app" -Wait -PassThru
  if ($p.ExitCode -ne 0) { Write-Host "INSTALL-ERROR $($p.ExitCode)" }
}
function Registered { @(Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall | Get-ItemProperty | Where-Object DisplayName -like 'MacVector*').Count }

"== environment"
try { Get-MpComputerStatus | Format-List AMRunningMode, RealTimeProtectionEnabled, OnAccessProtectionEnabled, BehaviorMonitorEnabled, IoavProtectionEnabled } catch { "Defender: $_" }
try { Get-MpPreference | Format-List DisableRealtimeMonitoring, ExclusionPath } catch { }
Get-Service WinDefend, WSearch, SysMain, PcaSvc, CDPSvc -ErrorAction SilentlyContinue | Format-Table Name, Status, StartType
Get-Volume | Format-Table DriveLetter, FileSystemType, Size
"== $Mode"
if ($Mode -ne 'provoke') {
$failed = 0
foreach ($round in 1..$Rounds) {
  $app = if ($Mode -eq 'same') { $base } else { "$base-$round" }
  Install $app
  if ($Mode -eq 'probe') {
    $files = @(Get-ChildItem $app -File | Where-Object Extension -in '.exe', '.dll', '.pak', '.bin' | ForEach-Object FullName) + "$app\resources\app.asar" + "$app\resources\backend\macvector-engine\macvector-engine.exe"
    [Probe]::Run($files, 3000, $find) | ForEach-Object { "probe round ${round}: $($_.Replace($app, ''))" }
  }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process "$app\$UninstallerName" -ArgumentList '/S', '/currentuser', "_?=$app" -Wait -PassThru
  $ms = $clock.ElapsedMilliseconds
  $left = Get-LeftFile $app -InPlace
  if ($p.ExitCode -ne 0 -or $left.Count) {
    $failed++
    "FAILED round $round after $ms ms, registered=$(Registered)"
    Get-UninstallReport $app $p.ExitCode $left
    foreach ($i in 1..20) { Start-Sleep -Milliseconds 500; $still = (Get-LeftFile $app -InPlace).Count; $holders = if ($still) { [FileHolders]::Find((Get-LeftFile $app -InPlace)[0].FullName) }; "  +$($i*500) ms: $still left, held by [$holders]" }
  } else { "ok round $round $ms ms" }
  Remove-Item $app -Recurse -Force -ErrorAction SilentlyContinue
}
"SUMMARY mode=$Mode rounds=$Rounds failed=$failed"

exit 0 }

"== provoked"
function Provoke([string]$name, [string]$file, [string]$share, [bool]$inPlace) {
  $app = "$base-held"; Install $app
  $h = [IO.File]::Open("$app\$file", 'Open', 'Read', $share)
  $extra = if ($inPlace) { @("_?=$app") } else { @() }
  $p = Start-Process "$app\$UninstallerName" -ArgumentList (@('/S', '/currentuser') + $extra) -Wait -PassThru
  Start-Sleep 2
  $left = Get-LeftFile $app -InPlace:$inPlace
  "PROVOKED $name share=$share inPlace=${inPlace}: registered=$(Registered) uninstallerLeft=$(Test-Path "$app\$UninstallerName") folderLeft=$(Test-Path $app)"
  Get-UninstallReport $app $p.ExitCode $left
  $h.Dispose(); Remove-Item $app -Recurse -Force -ErrorAction SilentlyContinue
  Install $app; Start-Process "$app\$UninstallerName" -ArgumentList '/S', '/currentuser' -Wait; Start-Sleep 2; Remove-Item $app -Recurse -Force -ErrorAction SilentlyContinue
}
Provoke 'exe' 'MacVector.exe' 'Read' $true
Provoke 'exe' 'MacVector.exe' 'Read' $false
Provoke 'exe' 'MacVector.exe' 'ReadWrite, Delete' $true
Provoke 'asar' 'resources\app.asar' 'Read' $false
