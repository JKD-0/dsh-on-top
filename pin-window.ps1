<#
  window-pin helper.

  Reads or toggles the Windows "always on top" flag of the DeepSeek Harness
  desktop window. Called by the window-pin Host plugin (index.js):

    -Action serve    read "state" / "toggle" lines from stdin and answer each
                     with one compact JSON line (the Host keeps this alive)
    -Action state    answer once and exit
    -Action toggle   flip the flag once and exit

  Every answer is one JSON object on stdout:
    {"ok":true,"pinned":true}
    {"ok":false,"message":"..."}
#>
param([ValidateSet('state', 'toggle', 'serve')][string]$Action = 'state')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class DshPinNative
{
    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int index);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TOPMOST = 0x00000008;
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
}
'@

function Find-DesktopWindow {
  # The packaged desktop app runs several processes; only the one that owns the
  # visible frame reports a main window handle.
  $process = Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessName -eq 'DeepSeek Harness' -and $_.MainWindowHandle -ne [IntPtr]::Zero } |
    Select-Object -First 1
  if ($null -eq $process) { throw 'DeepSeek Harness window not found; open the desktop app first' }
  return [IntPtr]$process.MainWindowHandle
}

function Test-Topmost([IntPtr]$Hwnd) {
  $style = [DshPinNative]::GetWindowLong($Hwnd, [DshPinNative]::GWL_EXSTYLE)
  return ($style -band [DshPinNative]::WS_EX_TOPMOST) -ne 0
}

function Invoke-PinAction([string]$Verb) {
  $hwnd = Find-DesktopWindow
  $pinned = Test-Topmost $hwnd

  if ($Verb -eq 'toggle') {
    $insertAfter = if ($pinned) { [DshPinNative]::HWND_NOTOPMOST } else { [DshPinNative]::HWND_TOPMOST }
    $flags = [DshPinNative]::SWP_NOMOVE -bor [DshPinNative]::SWP_NOSIZE
    if (-not [DshPinNative]::SetWindowPos($hwnd, $insertAfter, 0, 0, 0, 0, $flags)) {
      throw 'the window manager refused the always-on-top change'
    }
    Start-Sleep -Milliseconds 60
    $pinned = Test-Topmost $hwnd
  }

  return [pscustomobject]@{ ok = $true; pinned = $pinned }
}

function ConvertTo-AnswerLine([object]$Answer) {
  return ($Answer | ConvertTo-Json -Compress)
}

function Invoke-Answer([string]$Verb) {
  try {
    return Invoke-PinAction $Verb
  } catch {
    $message = $_.Exception.Message -replace '\s+', ' '
    return [pscustomobject]@{ ok = $false; message = $message }
  }
}

if ($Action -eq 'serve') {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $verb = $line.Trim().ToLowerInvariant()
    if ($verb -eq 'exit') { break }
    if ($verb -ne 'state' -and $verb -ne 'toggle') { continue }
    [Console]::Out.WriteLine((ConvertTo-AnswerLine (Invoke-Answer $verb)))
    [Console]::Out.Flush()
  }
  exit 0
}

$answer = Invoke-Answer $Action
[Console]::Out.WriteLine((ConvertTo-AnswerLine $answer))
if (-not $answer.ok) { exit 1 }
