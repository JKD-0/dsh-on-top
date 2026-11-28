<#
  window-pin helper.

  Reads or toggles the Windows "always on top" flag of the DeepSeek Harness
  desktop window. Called by the window-pin Host plugin (index.js):

    -Action serve    read "state" / "toggle" lines from stdin and answer each
                     with one compact JSON line (the Host keeps this alive)
    -Action state    answer once and exit
    -Action toggle   flip the flag once and exit
    -Action pin      force always-on-top once and exit
    -Action unpin    force not-on-top once and exit
    -Action zoom     report whether the window is maximized, once, and exit

  Every answer is one JSON object on stdout:
    {"ok":true,"pinned":true}
    {"ok":false,"message":"..."}
#>
param([ValidateSet('state', 'toggle', 'pin', 'unpin', 'zoom', 'serve')][string]$Action = 'state')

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

    [DllImport("user32.dll")]
    public static extern bool IsZoomed(IntPtr hWnd);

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
  if ($Verb -eq 'zoom') {
    return [pscustomobject]@{ ok = $true; zoomed = [DshPinNative]::IsZoomed($hwnd) }
  }
  $pinned = Test-Topmost $hwnd

  # toggle flips the flag; pin and unpin name the state they want so the Host can
  # restore a remembered state without racing another toggle.
  if ($Verb -eq 'toggle' -or $Verb -eq 'pin' -or $Verb -eq 'unpin') {
    $wanted = switch ($Verb) {
      'toggle' { -not $pinned }
      'pin' { $true }
      'unpin' { $false }
    }
    if ($wanted -ne $pinned) {
      $insertAfter = if ($wanted) { [DshPinNative]::HWND_TOPMOST } else { [DshPinNative]::HWND_NOTOPMOST }
      $flags = [DshPinNative]::SWP_NOMOVE -bor [DshPinNative]::SWP_NOSIZE
      if (-not [DshPinNative]::SetWindowPos($hwnd, $insertAfter, 0, 0, 0, 0, $flags)) {
        throw 'the window manager refused the always-on-top change'
      }
      Start-Sleep -Milliseconds 60
      $pinned = Test-Topmost $hwnd
    }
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
  # Serve reads answers one line per request, and between requests it watches the
  # window's maximized state so the Host can drop the pin while the window fills
  # the screen and restore it afterwards. The read is started asynchronously so
  # the poll and the request path share one loop.
  $lastZoomed = $null
  # Console.In wraps stdin in a synchronous reader whose ReadLineAsync blocks;
  # reading the standard input stream directly keeps the poll running while the
  # Host is quiet.
  $stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
  $pending = $stdin.ReadLineAsync()
  while ($true) {
    if ($pending.IsCompleted) {
      $line = $pending.Result
      if ($null -eq $line) { break }
      $verb = $line.Trim().ToLowerInvariant()
      if ($verb -eq 'exit') { break }
      if ($verb -in @('state', 'toggle', 'pin', 'unpin', 'zoom')) {
        [Console]::Out.WriteLine((ConvertTo-AnswerLine (Invoke-Answer $verb)))
        [Console]::Out.Flush()
      }
      $pending = $stdin.ReadLineAsync()
    }
    try {
      $zoomed = [DshPinNative]::IsZoomed((Find-DesktopWindow))
      if ($zoomed -ne $lastZoomed) {
        if ($null -ne $lastZoomed) {
          [Console]::Out.WriteLine((ConvertTo-AnswerLine ([pscustomobject]@{ event = 'zoom'; zoomed = $zoomed })))
          [Console]::Out.Flush()
        }
        $lastZoomed = $zoomed
      }
    } catch {
      # The window can vanish between polls while the app closes; the next poll retries.
    }
    Start-Sleep -Milliseconds 400
  }
  exit 0
}

$answer = Invoke-Answer $Action
[Console]::Out.WriteLine((ConvertTo-AnswerLine $answer))
if (-not $answer.ok) { exit 1 }
