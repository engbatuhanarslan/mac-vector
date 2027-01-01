param([string]$Setup, [string]$Mode, [int]$Rounds)
. "$PSScriptRoot/windows/installer_checks.ps1"
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class Probe {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string n, uint access, uint share, IntPtr s, uint disp, uint flags, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle h, int cls, ref int info, int size);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr LoadLibraryExW(string n, IntPtr f, uint flags);
  [DllImport("kernel32.dll")] public static extern bool FreeLibrary(IntPtr h);
  // Marks the file for deletion and takes it back. The error is the one DeleteFile would get.
  public static int CanDelete(string p) { using (var h = CreateFileW(p, 0x00010000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
    if (h.IsInvalid) return Marshal.GetLastWin32Error();
    int on = 1, off = 0; if (!SetFileInformationByHandle(h, 4, ref on, 1)) return Marshal.GetLastWin32Error();
    SetFileInformationByHandle(h, 4, ref off, 1); return 0; } }
  public static string[] Run(string f, int ms, Func<string,string[]> find) {
    var r = new List<string>(); var t = Stopwatch.StartNew(); int last = 0; long since = 0; string who = "";
    while (t.ElapsedMilliseconds < ms) { int e = CanDelete(f);
      if (e != last) { if (last != 0) r.Add("error " + last + " from " + since + " to " + t.ElapsedMilliseconds + " ms by=[" + who + "]"); last = e; since = t.ElapsedMilliseconds; who = e == 0 ? "" : string.Join(",", find(f)); } }
    if (last != 0) r.Add("error " + last + " from " + since + " ms on by=[" + who + "]");
    return r.ToArray(); }
}
'@
$find = [Delegate]::CreateDelegate([Func[string, string[]]], [FileHolders].GetMethod('Find'))
$base = "$env:RUNNER_TEMP\MacVector-stress"
$failed = 0
foreach ($round in 1..$Rounds) {
  $app = "$base-$round"
  Install-MacVector $Setup $app
  if ($Mode -eq 'deletable') {
    $hits = [Probe]::Run("$app\MacVector.exe", 2500, $find)
    "ok round $round"; $hits | ForEach-Object { "probe round ${round}: $_" }
    $p = Start-Process "$app\$UninstallerName" -ArgumentList '/S', '/currentuser', "_?=$app" -Wait -PassThru
  } else {
    $delay = Get-Random -Maximum 700; Start-Sleep -Milliseconds $delay
    $p = Start-Process "$app\$UninstallerName" -ArgumentList '/S', '/currentuser', "_?=$app" -Wait -PassThru
    $left = Get-LeftFile $app -InPlace
    if ($p.ExitCode -ne 0 -or $left.Count) { $failed++; "FAILED round $round delay=$delay"; Get-UninstallReport $app $p.ExitCode $left; Start-Sleep 1; "  1 s later: $($left.Count) files, error $([Probe]::CanDelete($left[0].FullName))" }
    else { "ok round $round delay=$delay" }
  }
  Remove-Item $app -Recurse -Force -ErrorAction SilentlyContinue
}
"SUMMARY mode=$Mode rounds=$Rounds failed=$failed"
if ($Mode -eq 'deletable') {
  $app = "$base-mapped"; Install-MacVector $Setup $app; Start-Sleep 2
  foreach ($flag in 0x2, 0x20, 0x22) { $h = [Probe]::LoadLibraryExW("$app\MacVector.exe", 0, $flag); "MAPPED flag=$flag loaded=$($h -ne 0) delete error=$([Probe]::CanDelete("$app\MacVector.exe"))"; [void][Probe]::FreeLibrary($h) }
}
