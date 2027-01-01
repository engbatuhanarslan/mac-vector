<#
Functions for the CI check that installs and removes MacVector on Windows. Dot-source this file.

A failed uninstall reports the exit code, the files that are left, whether MacVector is running and
which process holds a file. One generic message for all of these once hid the cause of a failure.
#>

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

/// Asks the Windows Restart Manager which processes have a file open.
public static class FileHolders {
    [StructLayout(LayoutKind.Sequential)]
    struct UniqueProcess { public int Id; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessInfo {
        public UniqueProcess Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string AppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string ServiceName;
        public int Type; public uint Status; public uint SessionId;
        [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
    }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    static extern int RmStartSession(out uint session, int flags, StringBuilder key);
    [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    static extern int RmRegisterResources(uint session, uint files, string[] names, uint apps, IntPtr app, uint services, string[] service);
    [DllImport("rstrtmgr.dll")]
    static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] ProcessInfo[] list, ref uint reasons);

    public static string[] Find(string path) {
        uint session;
        int error = RmStartSession(out session, 0, new StringBuilder(64));
        if (error != 0) return new[] { "unknown (Restart Manager error " + error + ")" };
        try {
            error = RmRegisterResources(session, 1, new[] { path }, 0, IntPtr.Zero, 0, null);
            uint needed = 0, count = 32, reasons = 0;
            var list = new ProcessInfo[count];
            if (error == 0) error = RmGetList(session, out needed, ref count, list, ref reasons);
            if (error != 0) return new[] { "unknown (Restart Manager error " + error + ")" };
            var found = new List<string>();
            for (int i = 0; i < count; i++) found.Add(list[i].AppName + " (pid " + list[i].Process.Id + ")");
            return found.ToArray();
        } finally { RmEndSession(session); }
    }
}
'@

$UninstallerName = 'Uninstall MacVector.exe'

function Get-LeftFile([string]$App, [switch]$InPlace) {
  # Started with _?= the uninstaller runs from the folder it removes, so its own file always stays.
  @(Get-ChildItem -LiteralPath $App -Recurse -Force -File -ErrorAction SilentlyContinue |
    Where-Object { -not ($InPlace -and $_.FullName -eq (Join-Path $App $UninstallerName)) })
}

function Get-UninstallReport([string]$App, $ExitCode, $Left) {
  "exit code: $ExitCode"
  "files left: $($Left.Count)"
  foreach ($file in $Left | Select-Object -First 20) {
    $holders = [FileHolders]::Find($file.FullName)
    $state = 'can be opened for writing'
    try { [IO.File]::Open($file.FullName, 'Open', 'ReadWrite', 'None').Dispose() } catch { $state = $_.Exception.InnerException.Message }
    "  $([IO.Path]::GetRelativePath($App, $file.FullName)): held by $(if ($holders) { $holders -join ', ' } else { 'no process' }); $state"
  }
  $running = @(Get-Process -Name 'MacVector', 'macvector-engine' -ErrorAction SilentlyContinue)
  "MacVector processes: $(if ($running) { ($running | ForEach-Object { "$($_.Name) (pid $($_.Id))" }) -join ', ' } else { 'none' })"
}

function Install-MacVector([string]$Setup, [string]$App) {
  $process = Start-Process $Setup -ArgumentList '/S', '/currentuser', "/D=$App" -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "The installer failed with exit code $($process.ExitCode)" }
  if (-not (Test-Path "$App\MacVector.exe")) { throw 'The installer reported success but installed nothing' }
}

function Get-Registration {
  Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall | Get-ItemProperty |
    Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'MacVector*' }
}

function Start-Uninstaller([string]$App) {
  # Run from a copy, as Windows does for a user. Only with _?= does the caller get the exit code.
  $copy = Join-Path $env:RUNNER_TEMP 'macvector-uninstaller.exe'
  Copy-Item -LiteralPath "$App\$UninstallerName" $copy -Force
  (Start-Process $copy -ArgumentList '/S', '/currentuser', "_?=$App" -Wait -PassThru).ExitCode
}

function Assert-Uninstalled([string]$App, $ExitCode) {
  # Read at once, before a process that holds a file is gone.
  $left = Get-LeftFile $App
  if ($ExitCode -ne 0 -or $left.Count -or (Test-Path $App) -or (Get-Registration)) {
    Get-UninstallReport $App $ExitCode $left | Write-Host
    Write-Host "folder exists: $(Test-Path $App); listed in Installed apps: $([bool](Get-Registration))"
    throw 'The uninstaller failed or left MacVector behind. See the report above.'
  }
}

function Uninstall-MacVector([string]$App) {
  Assert-Uninstalled $App (Start-Uninstaller $App)
}

function Test-UninstallWithHeldFile([string]$Setup, [string]$App) {
  # Another program keeps a file open: the uninstaller must say so and leave a way to try again.
  Install-MacVector $Setup $App
  $held = [IO.File]::Open("$App\MacVector.exe", 'Open', 'Read', 'Read')
  try {
    $code = Start-Uninstaller $App
    Get-UninstallReport $App $code (Get-LeftFile $App) | Write-Host
    if ($code -eq 0) { throw 'The uninstaller reported success although MacVector.exe is still there' }
    if (-not (Get-Registration)) { throw 'A failed uninstall removed the entry in Installed apps' }
    if (-not (Test-Path "$App\$UninstallerName")) { throw 'A failed uninstall removed the uninstaller' }
  } finally { $held.Dispose() }
  Uninstall-MacVector $App
  Write-Host 'ok: a held file stops the uninstall with an error, and the next try removes everything'

  # Explorer or a scanner lets go after a moment: the uninstaller must wait and then remove everything.
  Install-MacVector $Setup $App
  $held = [IO.File]::Open("$App\MacVector.exe", 'Open', 'Read', 'Read')
  $release = Start-ThreadJob { Start-Sleep 3; ($using:held).Dispose() }
  try { Uninstall-MacVector $App } finally { Receive-Job $release -Wait -AutoRemoveJob }
  Write-Host 'ok: a file held for 3 seconds does not stop the uninstall'
}

function Uninstall-AsUser([string]$App) {
  # The command behind "Installed apps". It returns at once, so -Wait also waits for its children.
  if ((Get-Registration).QuietUninstallString -notmatch '^"(.+?)" (.+)$') { throw 'MacVector is not listed in Installed apps' }
  $process = Start-Process $Matches[1] -ArgumentList $Matches[2] -Wait -PassThru
  Assert-Uninstalled $App $process.ExitCode
}
