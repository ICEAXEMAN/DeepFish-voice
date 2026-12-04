# dafeiyu-context foreground watcher.
# Prints one JSON line every 1.5 seconds describing the foreground window.
# Read-only: no screenshots, no file access, no network.
# Titles are base64-encoded so console code pages can never corrupt them.
# Keep this file pure ASCII: Windows PowerShell 5.1 reads .ps1 as ANSI unless a
# BOM is present, and CJK bytes would break parsing.

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class FishForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
'@

$nameCache = @{}

while ($true) {
  $h = [FishForeground]::GetForegroundWindow()
  $sb = New-Object System.Text.StringBuilder 1024
  [void][FishForeground]::GetWindowTextW($h, $sb, 1024)
  $title = $sb.ToString()

  $procId = 0
  [void][FishForeground]::GetWindowThreadProcessId($h, [ref]$procId)

  $proc = ''
  if ($procId -gt 0) {
    if ($nameCache.ContainsKey($procId)) {
      $proc = $nameCache[$procId]
    } else {
      $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($p) { $proc = $p.ProcessName.ToLowerInvariant(); $nameCache[$procId] = $proc }
    }
  }

  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($title))
  [Console]::Out.WriteLine('{"pid":' + $procId + ',"proc":"' + $proc + '","t":"' + $b64 + '"}')

  Start-Sleep -Milliseconds 1500
}
