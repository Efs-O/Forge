# desktopDriver.ps1 — long-lived Windows desktop input/capture driver (plan §4.5, §9).
#
# Protocol: one JSON object per line on stdin; one JSON object per line on
# stdout, echoing the request `id`. Per-monitor-DPI-aware (PER_MONITOR_AWARE_V2),
# PHYSICAL pixels throughout.
#
# Division of labor (B2/B3):
#   - The TypeScript wrapper (PowerShellDesktopDriver) OWNS the target-window
#     gate: it holds the approval (HWND+pid) bound to a capture, applies the
#     coordinate transform (image px / norm_1000 -> physical px), and runs the
#     pure TargetWindowGate before sending input.
#   - This script performs the Windows primitives. As a SECONDARY, atomic
#     defense it re-checks the foreground window against `expected_hwnd` at
#     SendInput time and refuses (sending nothing) if it changed, and reports
#     the foreground it observed in every input response. It wraps multi-step
#     input (drag) in try/finally so a held button is released on error (B3).
#   - `release_all` / `dispose` send button-up + key-up only for inputs Windows
#     reports as down, so an abort cannot leave input held and idle teardown
#     cannot synthesize a stray right-click (B3).

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

# --- Per-monitor DPI awareness BEFORE any user32 call (B6: physical pixels) ---
Add-Type -Namespace Forge -Name Dpi -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetProcessDpiAwarenessContext(System.IntPtr value);
'@
# PER_MONITOR_AWARE_V2 == -4
[void][Forge.Dpi]::SetProcessDpiAwarenessContext([System.IntPtr]::new(-4))

Add-Type -AssemblyName System.Drawing

# --- P/Invoke: user32 + gdi32 + the SendInput INPUT struct ---
Add-Type -TypeDefinition @'
namespace Forge {
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential)]
public struct RECT { public int Left, Top, Right, Bottom; }

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct MONITORINFOEX {
  public int cbSize;
  public RECT rcMonitor;
  public RECT rcWork;
  public uint dwFlags;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
}

/** One display, in PHYSICAL pixels (the process is per-monitor-aware v2). */
public class MonitorInfo {
  public int left, top, right, bottom;
  public bool primary;
  public string device;
}

[StructLayout(LayoutKind.Sequential)]
public struct POINT { public int x, y; }

[StructLayout(LayoutKind.Sequential)]
public struct GUITHREADINFO {
  public int cbSize; public uint flags;
  public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
  public RECT rcCaret;
}

[StructLayout(LayoutKind.Sequential)]
public struct MOUSEINPUT {
  public int dx, dy;
  public uint mouseData, dwFlags, time;
  public IntPtr dwExtraInfo;
}
[StructLayout(LayoutKind.Sequential)]
public struct KEYBDINPUT {
  public ushort wVk, wScan;
  public uint dwFlags, time;
  public IntPtr dwExtraInfo;
}
[StructLayout(LayoutKind.Sequential)]
public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL, wParamH; }

[StructLayout(LayoutKind.Explicit)]
public struct INPUTUNION {
  [FieldOffset(0)] public MOUSEINPUT mi;
  [FieldOffset(0)] public KEYBDINPUT ki;
  [FieldOffset(0)] public HARDWAREINPUT hi;
}
[StructLayout(LayoutKind.Sequential)]
public struct INPUT { public uint type; public INPUTUNION u; }

public static class Win32 {
  public const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
  public const uint MOUSEEVENTF_MOVE = 0x0001,
    MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004,
    MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010,
    MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040,
    MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000,
    MOUSEEVENTF_WHEEL = 0x0800;
  public const uint KEYEVENTF_EXTENDEDKEY = 0x0001, KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004,
    KEYEVENTF_SCANCODE = 0x0008;
  public const uint PW_RENDERFULLCONTENT = 2;
  public const uint SRCCOPY = 0x00CC0020;
  public const int SW_RESTORE = 9;
  public const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77,
    SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern IntPtr GetLastActivePopup(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr l);
  [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] inputs, int cb);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  // Build INPUTs here, not in PowerShell: PowerShell copies nested value
  // types, so `$inp.u.ki.wScan = ...` writes to a copy and SendInput got zeros.
  public static INPUT Key(ushort vk, ushort scan, uint flags) {
    var i = new INPUT { type = INPUT_KEYBOARD };
    i.u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags };
    return i;
  }
  public static INPUT Mouse(int dx, int dy, int data, uint flags) {
    var i = new INPUT { type = INPUT_MOUSE };
    i.u.mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = unchecked((uint)data), dwFlags = flags };
    return i;
  }
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);

  // R6: milliseconds since the last keyboard/mouse input. TickCount and
  // dwTime share the same unsigned 32-bit clock, so the unchecked difference
  // stays correct across the 24.9-day wrap; a failed call reports 0 ("not
  // idle"), which makes the focus retry wait its full budget instead of
  // assuming the user is idle.
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO lii);
  public static uint GetIdleMs() {
    LASTINPUTINFO lii = new LASTINPUTINFO();
    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref lii)) return 0;
    return unchecked((uint)Environment.TickCount - lii.dwTime);
  }

  // DWM cloak check (Raymond Chen, "visible but cloaked"): IsWindowVisible passes
  // for DWM-cloaked windows. Some have no on-screen rect (hidden shell surfaces,
  // suspended Store apps: 0x0, never a usable target); others carry a real rect
  // (a Settings window on another virtual desktop, full-screen overlays) and stay
  // focusable — SetForegroundWindow switches the virtual desktop. Get-AllWindows
  // therefore drops only cloaked windows whose rect is 0x0 or invalid. A failed
  // call (HRESULT != 0) means "keep the window", so an old DWM hides nothing.
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int cb);
  public const int DWMWA_CLOAKED = 14;
  public static bool IsCloaked(IntPtr h) {
    int cloaked;
    return DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0;
  }

  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
  [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
  // BitBlt is GDI (gdi32.dll), NOT user32. Declared against user32 it resolved to
  // no entry point, which killed every `kind:"monitor"` capture while window
  // capture (PrintWindow, user32) kept working (report §3.7).
  [DllImport("gdi32.dll", SetLastError = true)] public static extern bool BitBlt(IntPtr hdc, int x, int y, int w, int h,
    IntPtr hdcSrc, int xSrc, int ySrc, uint rop);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO gi);

  // ── Monitor enumeration (fix plan Phase 1, item 6) ──
  // Done in C#, not PowerShell: EnumDisplayMonitors hands the callback a `ref
  // RECT`, which a PowerShell scriptblock delegate cannot receive.
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
  public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprc, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);

  public static List<MonitorInfo> Monitors() {
    _monitors = new List<MonitorInfo>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, new MonitorEnumProc(AddMonitor), IntPtr.Zero);
    List<MonitorInfo> outp = _monitors;
    _monitors = null;
    // Deterministic order: primary first (that is what `monitor: 0` means), then
    // by physical left, top, and device name. A layout change re-enumerates.
    outp.Sort(delegate(MonitorInfo a, MonitorInfo b) {
      if (a.primary != b.primary) return a.primary ? -1 : 1;
      if (a.left != b.left) return a.left.CompareTo(b.left);
      if (a.top != b.top) return a.top.CompareTo(b.top);
      return string.Compare(a.device, b.device, StringComparison.Ordinal);
    });
    return outp;
  }

  private static List<MonitorInfo> _monitors;
  private static bool AddMonitor(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprc, IntPtr data) {
    if (_monitors == null) return true;
    MONITORINFOEX mi = new MONITORINFOEX();
    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
    if (!GetMonitorInfo(hMonitor, ref mi)) return true;
    MonitorInfo m = new MonitorInfo();
    m.left = mi.rcMonitor.Left; m.top = mi.rcMonitor.Top;
    m.right = mi.rcMonitor.Right; m.bottom = mi.rcMonitor.Bottom;
    m.primary = (mi.dwFlags & 1) != 0;   // MONITORINFOF_PRIMARY
    m.device = mi.szDevice ?? string.Empty;
    _monitors.Add(m);
    return true;
  }
}
}
'@

# --- Constants Claude required (1c/1d/2/3) ---
$GA_ROOT = 2
$MOUSEEVENTF_HWHEEL = 0x1000

# R4: what THIS driver put down and has not released yet. GetAsyncKeyState
# cannot see a scan-only key (wVk=0 has no VK to query), and the tracked
# button does not depend on the OS state read racing the release. A held
# name list travels to the one-shot child too (see -ReleaseAll below), so a
# crash releases keys the new process cannot observe on its own.
$script:heldKeys = New-Object System.Collections.ArrayList   # descriptors, in press order
$script:heldButton = ''                                      # 'left'|'right'|'middle'|''

# --- Key table (plan R5): name -> descriptor -------------------------------
# vk       Win32 virtual-key code; the scan is derived per layout by
#          MapVirtualKey unless `scan` is given.
# scan     explicit US Set-1 make code. Sent with KEYEVENTF_SCANCODE and
#          wVk=0 when there is no `vk` (punctuation), so the physical key
#          lands on ANY layout (the owner's machine is Greek); sent together
#          with `vk` when two keys share a VK (numenter vs enter).
# extended KEYEVENTF_EXTENDEDKEY, stated explicitly (R5): numenter is VK 0x0D
#          + scan 0x1C + EXTENDED, distinct from `enter`.
# Side-modifier VKs (de-facto standard): LShift 0xA0, RShift 0xA1, LCtrl
# 0xA2, RCtrl 0xA3, LAlt 0xA4, RAlt/AltGr 0xA5, LWin 0x5B, RWin 0x5C.
$KEYS = @{
  # Modifiers — left/generic and right (side keys kept for PowerShell, R2).
  'ctrl'        = @{ vk = 0x11 }
  'lctrl'       = @{ vk = 0x11 }
  'control'     = @{ vk = 0x11 }
  'control_l'   = @{ vk = 0x11 }
  'rctrl'       = @{ vk = 0xA3 }
  'control_r'   = @{ vk = 0xA3 }
  'alt'         = @{ vk = 0x12 }
  'lalt'        = @{ vk = 0x12 }
  'alt_l'       = @{ vk = 0x12 }
  'ralt'        = @{ vk = 0xA5 }
  'alt_r'       = @{ vk = 0xA5 }
  'altgr'       = @{ vk = 0xA5 }
  'shift'       = @{ vk = 0x10 }
  'lshift'      = @{ vk = 0x10 }
  'shift_l'     = @{ vk = 0x10 }
  'rshift'      = @{ vk = 0xA1 }
  'shift_r'     = @{ vk = 0xA1 }
  'win'         = @{ vk = 0x5B; extended = $true }
  'lwin'        = @{ vk = 0x5B; extended = $true }
  'super'       = @{ vk = 0x5B; extended = $true }
  'super_l'     = @{ vk = 0x5B; extended = $true }
  'rwin'        = @{ vk = 0x5C; extended = $true }
  'super_r'     = @{ vk = 0x5C; extended = $true }
  # Editing and navigation.
  'enter'       = @{ vk = 0x0D }
  'return'      = @{ vk = 0x0D }
  'numenter'    = @{ vk = 0x0D; scan = 0x1C; extended = $true }
  'kp_enter'    = @{ vk = 0x0D; scan = 0x1C; extended = $true }
  'tab'         = @{ vk = 0x09 }
  'esc'         = @{ vk = 0x1B }
  'escape'      = @{ vk = 0x1B }
  'backspace'   = @{ vk = 0x08 }
  'delete'      = @{ vk = 0x2E; extended = $true }
  'del'         = @{ vk = 0x2E; extended = $true }
  'space'       = @{ vk = 0x20 }
  'up'          = @{ vk = 0x26; extended = $true }
  'down'        = @{ vk = 0x28; extended = $true }
  'left'        = @{ vk = 0x25; extended = $true }
  'right'       = @{ vk = 0x27; extended = $true }
  'home'        = @{ vk = 0x24; extended = $true }
  'end'         = @{ vk = 0x23; extended = $true }
  'pageup'      = @{ vk = 0x21; extended = $true }
  'prior'       = @{ vk = 0x21; extended = $true }
  'page_up'     = @{ vk = 0x21; extended = $true }
  'pagedown'    = @{ vk = 0x22; extended = $true }
  'next'        = @{ vk = 0x22; extended = $true }
  'page_down'   = @{ vk = 0x22; extended = $true }
  'insert'      = @{ vk = 0x2D; extended = $true }
  # Locks and system keys.
  'capslock'    = @{ vk = 0x14 }
  'caps_lock'   = @{ vk = 0x14 }
  'numlock'     = @{ vk = 0x90; extended = $true }
  'num_lock'    = @{ vk = 0x90; extended = $true }
  'scrolllock'  = @{ vk = 0x91; extended = $true }
  'scroll_lock' = @{ vk = 0x91; extended = $true }
  'printscreen' = @{ vk = 0x2C; extended = $true }
  'print'       = @{ vk = 0x2C; extended = $true }
  'pause'       = @{ vk = 0x13 }
  'menu'        = @{ vk = 0x5D; extended = $true }
  # Number pad (VK-driven; scan derived per layout).
  'num0' = @{ vk = 0x60 }; 'num1' = @{ vk = 0x61 }; 'num2' = @{ vk = 0x62 }
  'num3' = @{ vk = 0x63 }; 'num4' = @{ vk = 0x64 }; 'num5' = @{ vk = 0x65 }
  'num6' = @{ vk = 0x66 }; 'num7' = @{ vk = 0x67 }; 'num8' = @{ vk = 0x68 }
  'num9' = @{ vk = 0x69 }
  'numadd'      = @{ vk = 0x6B }
  'numsubtract' = @{ vk = 0x6D }
  'nummultiply' = @{ vk = 0x6A }
  'numdivide'   = @{ vk = 0x6F; extended = $true }
  'numdecimal'  = @{ vk = 0x6E }
  'kp_0' = @{ vk = 0x60 }; 'kp_1' = @{ vk = 0x61 }; 'kp_2' = @{ vk = 0x62 }
  'kp_3' = @{ vk = 0x63 }; 'kp_4' = @{ vk = 0x64 }; 'kp_5' = @{ vk = 0x65 }
  'kp_6' = @{ vk = 0x66 }; 'kp_7' = @{ vk = 0x67 }; 'kp_8' = @{ vk = 0x68 }
  'kp_9' = @{ vk = 0x69 }
  'kp_add'      = @{ vk = 0x6B }
  'kp_subtract' = @{ vk = 0x6D }
  'kp_multiply' = @{ vk = 0x6A }
  'kp_divide'   = @{ vk = 0x6F; extended = $true }
  'kp_decimal'  = @{ vk = 0x6E }
  # Function keys (f1-f12 below; f13-f24 added per R5).
  'f1' = @{ vk = 0x70 }; 'f2' = @{ vk = 0x71 }; 'f3' = @{ vk = 0x72 }
  'f4' = @{ vk = 0x73 }; 'f5' = @{ vk = 0x74 }; 'f6' = @{ vk = 0x75 }
  'f7' = @{ vk = 0x76 }; 'f8' = @{ vk = 0x77 }; 'f9' = @{ vk = 0x78 }
  'f10' = @{ vk = 0x79 }; 'f11' = @{ vk = 0x7A }; 'f12' = @{ vk = 0x7B }
  'f13' = @{ vk = 0x7C }; 'f14' = @{ vk = 0x7D }; 'f15' = @{ vk = 0x7E }
  'f16' = @{ vk = 0x7F }; 'f17' = @{ vk = 0x80 }; 'f18' = @{ vk = 0x81 }
  'f19' = @{ vk = 0x82 }; 'f20' = @{ vk = 0x83 }; 'f21' = @{ vk = 0x84 }
  'f22' = @{ vk = 0x85 }; 'f23' = @{ vk = 0x86 }; 'f24' = @{ vk = 0x87 }
  # Punctuation by US Set-1 make code (scan-only, wVk=0 — R5). The name and
  # the single character both resolve to the same physical key.
  'grave'       = @{ scan = 0x29 }
  'backquote'   = @{ scan = 0x29 }
  '`'           = @{ scan = 0x29 }
  'minus'       = @{ scan = 0x0C }
  '-'           = @{ scan = 0x0C }
  'equal'       = @{ scan = 0x0D }
  '='           = @{ scan = 0x0D }
  'bracketleft' = @{ scan = 0x1A }
  '['           = @{ scan = 0x1A }
  'bracketright'= @{ scan = 0x1B }
  ']'           = @{ scan = 0x1B }
  'backslash'   = @{ scan = 0x2B }
  '\'           = @{ scan = 0x2B }
  'semicolon'   = @{ scan = 0x27 }
  ';'           = @{ scan = 0x27 }
  'apostrophe'  = @{ scan = 0x28 }
  "'"           = @{ scan = 0x28 }
  'comma'       = @{ scan = 0x33 }
  ','           = @{ scan = 0x33 }
  'period'      = @{ scan = 0x34 }
  '.'           = @{ scan = 0x34 }
  'slash'       = @{ scan = 0x35 }
  '/'           = @{ scan = 0x35 }
  # '+'/'plus' = VK_OEM_PLUS: the shifted behaviour is the target app's
  # decision (R5), so this stays VK-driven; numadd (0x6B) is the numpad one.
  'plus'        = @{ vk = 0xBB }
  '+'           = @{ vk = 0xBB }
}
# Letters and digits: their VK codes equal the uppercase ASCII code.
foreach ($c in [char[]]'abcdefghijklmnopqrstuvwxyz0123456789') { $KEYS[[string]$c] = @{ vk = [int][char]::ToUpper($c) } }
# Modifiers whose held state GetAsyncKeyState already reports, so Send-ReleaseAll
# does not need them in $script:heldKeys (R4: track NON-modifier keys).
$MODIFIER_VKS = @(0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5)

function Get-CodePoints([string]$s) {
  # Comma-joined UTF-16 code units, so a test can name the exact code points that
  # arrived instead of comparing a string that may differ only in invisible ways.
  # Returned as a string because ConvertTo-Json in 5.1 can collapse a
  # single-element array into a scalar.
  if ($null -eq $s -or $s.Length -eq 0) { return '' }
  $units = for ($i = 0; $i -lt $s.Length; $i++) { [int][char]$s[$i] }
  return ($units -join ',')
}
function Write-Response($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 8))
  [Console]::Out.Flush()
}
function Get-WindowText([IntPtr]$h) {
  $sb = New-Object System.Text.StringBuilder 1024
  [void][Forge.Win32]::GetWindowText($h, $sb, 1024)
  return $sb.ToString()
}
function Get-WindowClass([IntPtr]$h) {
  $sb = New-Object System.Text.StringBuilder 512
  [void][Forge.Win32]::GetClassName($h, $sb, 512)
  return $sb.ToString()
}
function Get-ForegroundInfo {
  $fg = [Forge.Win32]::GetForegroundWindow()
  $pid2 = 0
  [void][Forge.Win32]::GetWindowThreadProcessId($fg, [ref]$pid2)
  return @{ hwnd = $fg.ToString(); pid = $pid2; title = (Get-WindowText $fg) }
}
function Wait-Foreground([IntPtr]$h, [int]$ms) {
  $until = [System.Environment]::TickCount + $ms
  do { if ([Forge.Win32]::GetForegroundWindow() -eq $h) { return $true }; Start-Sleep -Milliseconds 25 }
  while ([System.Environment]::TickCount -lt $until)
  return $false
}
# R6 seam: the idle clock is a separate overridable function, and the poll
# count is integer math on the poll interval — no TickCount comparison, so the
# wait cannot be fooled by the 24.9-day clock wrap. The unit harness replaces
# Get-IdleMs and Start-Sleep and drives this with a fake clock (no real sleeps).
function Get-IdleMs {
  return [Forge.Win32]::GetIdleMs()
}
function Wait-UserIdle([int]$idleMs, [int]$maxMs, [int]$pollMs = 250) {
  $polls = [Math]::Max(1, [int]($maxMs / $pollMs))
  for ($i = 0; $i -lt $polls; $i++) {
    # Assigned first: after a bare command call PowerShell passes `-ge ...` as
    # arguments and tests the call's truthiness instead of comparing, so the
    # inline form would read ANY non-zero idle value as idle at once.
    $idle = Get-IdleMs
    if ($idle -ge $idleMs) { return $true }
    Start-Sleep -Milliseconds $pollMs
  }
  return $false
}
function Focus-Window([IntPtr]$h) {
  if ([Forge.Win32]::IsIconic($h)) { [void][Forge.Win32]::ShowWindow($h, 9) }
  [void][Forge.Win32]::SetForegroundWindow($h)
  if (Wait-Foreground $h 500) { return 'ok' }
  $fgPid = 0
  $fgThread = [Forge.Win32]::GetWindowThreadProcessId([Forge.Win32]::GetForegroundWindow(), [ref]$fgPid)
  $me = [Forge.Win32]::GetCurrentThreadId()
  $attached = ($fgThread -ne 0 -and $fgThread -ne $me -and [Forge.Win32]::AttachThreadInput($me, $fgThread, $true))
  try {
    [void][Forge.Win32]::BringWindowToTop($h)
    [void][Forge.Win32]::SetForegroundWindow($h)
  } finally { if ($attached) { [void][Forge.Win32]::AttachThreadInput($me, $fgThread, $false) } }
  if (Wait-Foreground $h 500) { return 'ok_attached' }
  # Last try: Windows lets the process that sent the last input event set the
  # foreground. When an unrelated app holds it (a browser opened by
  # open_url_in_browser), the two tries above are refused; an Alt tap from this
  # driver earns that right. Send-Inputs throws when UIPI blocks the input.
  Send-Inputs @((New-VkInput 0x12 $false), (New-VkInput 0x12 $true))
  [void][Forge.Win32]::SetForegroundWindow($h)
  if (Wait-Foreground $h 500) { return 'ok_input' }
  return 'refused_focus_lock'
}
function Get-WindowInfo([IntPtr]$h) {
  $rect = New-Object Forge.RECT
  [void][Forge.Win32]::GetWindowRect($h, [ref]$rect)
  $pid2 = 0
  [void][Forge.Win32]::GetWindowThreadProcessId($h, [ref]$pid2)
  $proc = Get-Process -Id $pid2 -EA SilentlyContinue
  $startTime = -1
  if ($proc) { try { $startTime = ([DateTimeOffset]$proc.StartTime).ToUnixTimeMilliseconds() } catch {} }
  return @{
    id = $h.ToString(); title = (Get-WindowText $h); class = (Get-WindowClass $h); pid = $pid2
    process_name = if ($proc) { $proc.ProcessName } else { '' }
    process_start_time = $startTime; is_iconic = [Forge.Win32]::IsIconic($h)
    rect = @{ x = $rect.Left; y = $rect.Top; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top }
  }
}
function Get-AllWindows {
  $list = New-Object System.Collections.ArrayList
  $cb = [Forge.Win32+EnumWindowsProc]{ param($h, $l) if ([Forge.Win32]::IsWindowVisible($h)) { [void]$list.Add($h) }; return $true }
  [void][Forge.Win32]::EnumWindows($cb, [IntPtr]::Zero)
  $result = @()
  foreach ($h in $list) {
    $info = Get-WindowInfo $h
    if (-not $info.title) { continue }
    # Drop a cloaked window only when it also has no real rect: cloaked windows
    # with a rect (Settings on another virtual desktop, full-screen overlays) are
    # focusable and capturable, and desktop_windows promises every top-level one.
    $r = $info.rect
    if ([Forge.Win32]::IsCloaked($h) -and ($r.width -le 0 -or $r.height -le 0)) { continue }
    $result += $info
  }
  return $result
}
function Find-Window($title, $id) {
  $all = Get-AllWindows
  if ($id) { $w = $all | Where-Object { $_.id -eq $id } | Select-Object -First 1; if ($w) { return $w }; return $null }
  if (-not $title) { return $null }
  # Exact title first, then a literal substring: -like would read [ ] * ? in a
  # title as wildcards. More than one hit is refused, never the first one taken,
  # because the approval names the window this resolves to.
  $hits = @($all | Where-Object { $_.title -eq $title })
  if ($hits.Count -eq 0) {
    $hits = @($all | Where-Object { $_.title.IndexOf($title, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  }
  if ($hits.Count -gt 1) {
    $names = ($hits | Select-Object -First 8 | ForEach-Object { "$($_.id) `"$($_.title)`" ($($_.process_name))" }) -join '; '
    throw "$($hits.Count) windows match `"$title`": $names - pass window_id from desktop_windows, or a longer title"
  }
  if ($hits.Count -eq 1) { return $hits[0] }
  return $null
}
function New-MouseInput($dx, $dy, $flags, $data) {
  # $data is SIGNED (wheel deltas are negative for down/left); C# reinterprets it.
  return [Forge.Win32]::Mouse([int]$dx, [int]$dy, [int]$data, [uint32]$flags)
}
function New-UnicodeInput([char]$c, $up) {
  $flags = [Forge.Win32]::KEYEVENTF_UNICODE
  if ($up) { $flags = $flags -bor [Forge.Win32]::KEYEVENTF_KEYUP }
  return [Forge.Win32]::Key([uint16]0, [uint16]$c, [uint32]$flags)
}
# R5 extended set: 0x2C printscreen, 0x5D apps, 0x6F numpad divide and 0x90
# numlock added; 0xA1 (RShift) stays NON-extended.
$EXTENDED_VKS = @(0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2C, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D, 0x6F, 0x90, 0xA3, 0xA5)
function New-VkInput($vk, $up) {
  $flags = 0
  if ($EXTENDED_VKS -contains [int]$vk) { $flags = $flags -bor [Forge.Win32]::KEYEVENTF_EXTENDEDKEY }
  if ($up) { $flags = $flags -bor [Forge.Win32]::KEYEVENTF_KEYUP }
  $scan = [uint16][Forge.Win32]::MapVirtualKey([uint32]$vk, 0)
  return [Forge.Win32]::Key([uint16]$vk, $scan, [uint32]$flags)
}
# R5: scan-code input with wVk = 0 — KEYEVENTF_SCANCODE makes Windows read
# wScan only, so the physical key lands whatever layout its VK maps to.
function New-ScanInput($scan, $up, $extended) {
  $flags = [Forge.Win32]::KEYEVENTF_SCANCODE
  if ($extended) { $flags = $flags -bor [Forge.Win32]::KEYEVENTF_EXTENDEDKEY }
  if ($up) { $flags = $flags -bor [Forge.Win32]::KEYEVENTF_KEYUP }
  return [Forge.Win32]::Key([uint16]0, [uint16]$scan, [uint32]$flags)
}
# R5: build the INPUT from a key-table descriptor. The `extended` flag is
# explicit on the descriptor; vk-driven keys without one fall back to the
# extended set. A descriptor with `scan` sends that code instead of the
# MapVirtualKey result (numenter), and a descriptor without `vk` is the
# scan-only punctuation path.
function New-DescriptorInput($d, $up) {
  $extended = $false
  if ($d.Contains('extended')) { $extended = [bool]$d['extended'] }
  elseif ($d.Contains('vk')) { $extended = $EXTENDED_VKS -contains [int]$d['vk'] }
  if ($d.Contains('vk')) {
    $scan = if ($d.Contains('scan')) { [uint16]$d['scan'] } else { [uint16][Forge.Win32]::MapVirtualKey([uint32]$d['vk'], 0) }
    $flags = 0
    if ($extended) { $flags = $flags -bor [Forge.Win32]::KEYEVENTF_EXTENDEDKEY }
    if ($up) { $flags = $flags -bor [Forge.Win32]::KEYEVENTF_KEYUP }
    return [Forge.Win32]::Key([uint16]$d['vk'], $scan, [uint32]$flags)
  }
  return New-ScanInput ([uint16]$d['scan']) $up $extended
}
function New-KeyInput($name, $up) {
  return New-DescriptorInput (Resolve-Key $name) $up
}
# R9: the refusal keeps the `unknown key '<k>'` prefix a model already learned
# and adds one line naming the key families and the +-joined chord form.
function Get-UnknownKeyReason($k) {
  return "unknown key '$k' - supported: letters/digits; ctrl, alt, shift, win (and rctrl, ralt, rshift, rwin); enter, return, tab, esc, backspace, delete, space; arrows, home, end, insert, pageup, pagedown, prior, next; f1-f24; capslock, numlock, scrolllock, printscreen, pause, menu; numpad num0-num9, numadd, numsubtract, nummultiply, numdivide, numdecimal, numenter (or KP_0-KP_9, KP_Add, KP_Enter); punctuation by name or character (`` - = [ \ ] ; ' , . / +). Send a chord as separate names, or +-joined like `"ctrl+x`"."
}
function Resolve-Key([string]$name) {
  # `$script:KEYS`, not `$KEYS`: PowerShell names are case-insensitive and
  # dynamically scoped, so a caller's `$keys` local would shadow the table.
  if (-not $script:KEYS.ContainsKey($name)) { throw (Get-UnknownKeyReason $name) }
  return $script:KEYS[$name]
}
# Hold/release a modifier chord around an action (R10 `modifiers`): every name
# resolves before the first send, downs go in order and ups in reverse so the
# target's keyboard state settles, exactly like the press handler.
function Send-ModifierChord($mods, $up) {
  $names = @($mods)
  if ($names.Count -eq 0) { return }
  foreach ($n in $names) { $null = Resolve-Key "$n" }
  if ($up) {
    for ($i = $names.Count - 1; $i -ge 0; $i--) {
      Send-Inputs @((New-KeyInput "$($names[$i])" $true))
      if ($i -gt 0) { Start-Sleep -Milliseconds 10 }
    }
  } else {
    for ($i = 0; $i -lt $names.Count; $i++) {
      Send-Inputs @((New-KeyInput "$($names[$i])" $false))
      if ($i -lt ($names.Count - 1)) { Start-Sleep -Milliseconds 10 }
    }
  }
}
function Send-Inputs($inputList) {
  $arr = New-Object Forge.INPUT[] $inputList.Count
  for ($i = 0; $i -lt $inputList.Count; $i++) { $arr[$i] = $inputList[$i] }
  $cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type]'Forge.INPUT')
  $sent = [Forge.Win32]::SendInput([uint32]$arr.Length, $arr, $cb)
  if ($sent -ne [uint32]$arr.Length) {
    throw "SendInput blocked (sent $sent of $($arr.Length)) - target may be elevated (UIPI); re-approve a non-elevated window"
  }
}
function Send-AbsoluteMove([double]$x, [double]$y) {
  $vx = [int][Forge.Win32]::GetSystemMetrics(76); $vy = [int][Forge.Win32]::GetSystemMetrics(77)
  $vw = [int][Forge.Win32]::GetSystemMetrics(78); $vh = [int][Forge.Win32]::GetSystemMetrics(79)
  $nx = [int](($x - $vx) * 65535.0 / $vw); $ny = [int](($y - $vy) * 65535.0 / $vh)
  $flags = [Forge.Win32]::MOUSEEVENTF_MOVE -bor [Forge.Win32]::MOUSEEVENTF_ABSOLUTE -bor [Forge.Win32]::MOUSEEVENTF_VIRTUALDESK
  Send-Inputs @((New-MouseInput $nx $ny $flags 0))
}
function Send-Button($down, $button) {
  $map = @{ left = @([Forge.Win32]::MOUSEEVENTF_LEFTDOWN, [Forge.Win32]::MOUSEEVENTF_LEFTUP)
    right = @([Forge.Win32]::MOUSEEVENTF_RIGHTDOWN, [Forge.Win32]::MOUSEEVENTF_RIGHTUP)
    middle = @([Forge.Win32]::MOUSEEVENTF_MIDDLEDOWN, [Forge.Win32]::MOUSEEVENTF_MIDDLEUP) }
  $idx = if ($down) { 0 } else { 1 }
  Send-Inputs @((New-MouseInput 0 0 $map[$button][$idx] 0))
}
# R8/R4 drag motion, factored so the driver harness can stub its primitives
# and count steps without real sleeps: hover at the start (~120 ms, so thin
# resize handles pick the cursor up), press, step to the end in <=8 px steps
# (min 8, capped at 120 — R8), ~10 ms apart, ~50 ms before the button-up.
# Given modifiers are held across the whole gesture and released in `finally`.
function Invoke-Drag($fx, $fy, $tx, $ty, $mods) {
  # Statement-form if/else, not `if`-as-expression: an empty array emitted as
  # statement output is unrolled to nothing, so an expression assignment
  # captures $null — and Send-ModifierChord would send it as one blank name.
  # The check runs before `$mods` is reassigned, so the input is never lost.
  if ($null -ne $mods) { $mods = @($mods) } else { $mods = @() }
  foreach ($n in $mods) { $null = Resolve-Key "$n" }
  Send-AbsoluteMove $fx $fy
  Start-Sleep -Milliseconds 120
  Send-Button $true 'left'
  Send-ModifierChord $mods $false
  try {
    $dx = [double]$tx - [double]$fx
    $dy = [double]$ty - [double]$fy
    $dist = [Math]::Ceiling([Math]::Sqrt($dx * $dx + $dy * $dy))
    $steps = [Math]::Min([Math]::Max(8, [Math]::Ceiling($dist / 8)), 120)
    for ($s = 1; $s -le $steps; $s++) {
      $ix = [double]$fx + $dx * $s / $steps
      $iy = [double]$fy + $dy * $s / $steps
      Send-AbsoluteMove $ix $iy
      Start-Sleep -Milliseconds 10
    }
    Start-Sleep -Milliseconds 50
  } finally {
    Send-ModifierChord $mods $true
    Send-Button $false 'left'
  }
}
function Test-InputDown([int]$virtualKey) {
  # GetAsyncKeyState's high bit is the current down state. Sending a bare UP
  # for an input that is already up is not harmless: RIGHTUP at the current
  # cursor can make Electron/VS Code open a context menu during driver cleanup.
  return (([int][Forge.Win32]::GetAsyncKeyState($virtualKey) -band 0x8000) -ne 0)
}
function Send-ReleaseAll {
  $ups = New-Object System.Collections.ArrayList
  # R4: release what THIS driver tracked first and explicitly. A scan-only key
  # (wVk=0) has no VK for GetAsyncKeyState to report, and the tracked button
  # does not depend on the OS state read racing the release.
  if ($script:heldButton -ne '') {
    $upFlag = @{ left = 0x0004; right = 0x0010; middle = 0x0040 }[$script:heldButton]
    [void]$ups.Add((New-MouseInput 0 0 $upFlag 0))
    $script:heldButton = ''
  }
  if ($script:heldKeys.Count -gt 0) {
    for ($i = $script:heldKeys.Count - 1; $i -ge 0; $i--) {
      [void]$ups.Add((New-DescriptorInput $script:heldKeys[$i] $true))
    }
    $script:heldKeys.Clear()
  }
  if (Test-InputDown 0x01) { [void]$ups.Add((New-MouseInput 0 0 0x0004 0)) }  # VK_LBUTTON / LEFTUP
  if (Test-InputDown 0x02) { [void]$ups.Add((New-MouseInput 0 0 0x0010 0)) }  # VK_RBUTTON / RIGHTUP
  if (Test-InputDown 0x04) { [void]$ups.Add((New-MouseInput 0 0 0x0040 0)) }  # VK_MBUTTON / MIDDLEUP
  # R4: 0xA5 (VK_RMENU / right Alt / AltGr) joins the modifier sweep.
  foreach ($vk in @(0x11, 0xA2, 0xA3, 0x10, 0xA0, 0xA1, 0x12, 0xA4, 0xA5, 0x5B, 0x5C)) {
    if (Test-InputDown $vk) { [void]$ups.Add((New-VkInput $vk $true)) }
  }
  if ($ups.Count -eq 0) { return }
  # A failed release must be reported: an ok reply makes the transport skip its
  # one-shot fallback, and the key or button stays held system-wide.
  try { Send-Inputs $ups } catch { throw "could not release held keys/buttons: $($_.Exception.Message)" }
}
$MAX_EDGE = 1344
function New-ResizedPng([System.Drawing.Bitmap]$img, [int]$maxEdge) {
  $w = $img.Width; $h = $img.Height
  $longest = [Math]::Max($w, $h)
  if ($longest -le $maxEdge) {
    $ms = New-Object System.IO.MemoryStream
    $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    return @{ png = $ms.ToArray(); width = $w; height = $h }
  }
  $scale = $maxEdge / $longest
  $nw = [Math]::Max(1, [int]($w * $scale)); $nh = [Math]::Max(1, [int]($h * $scale))
  $resized = New-Object System.Drawing.Bitmap($nw, $nh)
  $g = [System.Drawing.Graphics]::FromImage($resized)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($img, 0, 0, $nw, $nh)
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $resized.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $resized.Dispose()
  return @{ png = $ms.ToArray(); width = $nw; height = $nh }
}
function Capture-Window([IntPtr]$h) {
  $rect = New-Object Forge.RECT
  [void][Forge.Win32]::GetWindowRect($h, [ref]$rect)
  $w = $rect.Right - $rect.Left; $hgt = $rect.Bottom - $rect.Top
  if ($w -le 0 -or $hgt -le 0) { throw 'window has zero size' }
  $screenDC = [Forge.Win32]::GetDC([IntPtr]::Zero)
  $memDC = [IntPtr]::Zero; $bmp = [IntPtr]::Zero; $old = [IntPtr]::Zero; $img = $null
  try {
    $memDC = [Forge.Win32]::CreateCompatibleDC($screenDC)
    $bmp = [Forge.Win32]::CreateCompatibleBitmap($screenDC, $w, $hgt)
    $old = [Forge.Win32]::SelectObject($memDC, $bmp)
    $ok = [Forge.Win32]::PrintWindow($h, $memDC, [Forge.Win32]::PW_RENDERFULLCONTENT)
    [void][Forge.Win32]::SelectObject($memDC, $old)
    if (-not $ok) { throw 'PrintWindow failed for this window' }
    $img = [System.Drawing.Bitmap]::FromHbitmap($bmp)
    $resized = New-ResizedPng $img $MAX_EDGE
    return @{ png_base64 = [Convert]::ToBase64String($resized.png); capture_width = $w; capture_height = $hgt; image_width = $resized.width; image_height = $resized.height; origin = @{ x = $rect.Left; y = $rect.Top }; dpi_scale = [math]::Round([Forge.Win32]::GetDpiForSystem() / 96.0, 2) }
  } finally {
    if ($img) { $img.Dispose() }
    if ($bmp -ne [IntPtr]::Zero) { [void][Forge.Win32]::DeleteObject($bmp) }
    if ($memDC -ne [IntPtr]::Zero) { [void][Forge.Win32]::DeleteDC($memDC) }
    [void][Forge.Win32]::ReleaseDC([IntPtr]::Zero, $screenDC)
  }
}
function Capture-Region([int]$srcX, [int]$srcY, [int]$w, [int]$hgt) {
  # One screen region -> PNG, in physical pixels. Shared by the monitor and
  # virtual-desktop paths. GDI objects are released in `finally` so a failed
  # capture cannot leak a DC or a bitmap handle, and a BitBlt that returns false
  # is an error — never a blank image reported as a success.
  if ($w -le 0 -or $hgt -le 0) { throw 'capture region has zero size' }
  $screenDC = [Forge.Win32]::GetDC([IntPtr]::Zero)
  $memDC = [IntPtr]::Zero; $bmp = [IntPtr]::Zero; $old = [IntPtr]::Zero; $img = $null
  try {
    $memDC = [Forge.Win32]::CreateCompatibleDC($screenDC)
    if ($memDC -eq [IntPtr]::Zero) { throw 'CreateCompatibleDC failed' }
    $bmp = [Forge.Win32]::CreateCompatibleBitmap($screenDC, $w, $hgt)
    if ($bmp -eq [IntPtr]::Zero) { throw 'CreateCompatibleBitmap failed' }
    $old = [Forge.Win32]::SelectObject($memDC, $bmp)
    # xSrc/ySrc are the region's physical origin: a monitor left of the primary
    # has a negative left, and BitBlt reads from the screen DC in the same
    # virtual-screen space GetSystemMetrics/EnumDisplayMonitors report.
    $ok = [Forge.Win32]::BitBlt($memDC, 0, 0, $w, $hgt, $screenDC, $srcX, $srcY, [Forge.Win32]::SRCCOPY)
    [void][Forge.Win32]::SelectObject($memDC, $old)
    if (-not $ok) { throw "BitBlt failed for region ($srcX,$srcY ${w}x${hgt}) (Win32 error $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
    $img = [System.Drawing.Bitmap]::FromHbitmap($bmp)
    $resized = New-ResizedPng $img $MAX_EDGE
    return @{ png_base64 = [Convert]::ToBase64String($resized.png); capture_width = $w; capture_height = $hgt; image_width = $resized.width; image_height = $resized.height; origin = @{ x = $srcX; y = $srcY }; dpi_scale = [math]::Round([Forge.Win32]::GetDpiForSystem() / 96.0, 2) }
  } finally {
    if ($img) { $img.Dispose() }
    if ($bmp -ne [IntPtr]::Zero) { [void][Forge.Win32]::DeleteObject($bmp) }
    if ($memDC -ne [IntPtr]::Zero) { [void][Forge.Win32]::DeleteDC($memDC) }
    [void][Forge.Win32]::ReleaseDC([IntPtr]::Zero, $screenDC)
  }
}
function Get-Monitors {
  # Physical rects + primary flag, in the documented order: primary first, then
  # left, top, device name. Re-enumerated per request, so a layout change moves
  # the indices with it rather than leaving a stale mapping.
  return ,([Forge.Win32]::Monitors())
}
function Get-MonitorCapture([int]$index) {
  # `monitor: 0` is the PRIMARY display, not the whole virtual desktop — the
  # previous code ignored the index and captured every screen while calling the
  # result "monitor" (fix plan Phase 1, item 6). An out-of-range index names the
  # available range instead of silently substituting a different region.
  if ($index -lt 0) { throw "monitor index must be 0 or greater (got $index)" }
  $mons = Get-Monitors
  if ($mons.Count -eq 0) { throw 'no display is attached' }
  if ($index -ge $mons.Count) {
    throw "monitor $index does not exist: $([string]::Join(', ', (0..($mons.Count - 1)))) are available ($($mons.Count) display(s))"
  }
  $m = $mons[$index]
  $cap = Capture-Region $m.left $m.top ($m.right - $m.left) ($m.bottom - $m.top)
  $cap.monitor_index = $index
  $cap.monitor_count = $mons.Count
  $cap.monitor_device = $m.device
  $cap.title = "monitor $index ($($m.device))"
  return $cap
}
function Test-Target($expectedHwnd, $expectedPid, $expectedStartTime, $point) {
  $expectedPtr = [IntPtr]$expectedHwnd
  $fg = [Forge.Win32]::GetForegroundWindow()
  if ($fg -ne $expectedPtr) {
    return @{ ok = $false; reason = "target lost focus (foreground is '$(Get-WindowText $fg)'): call desktop_capture to re-capture and re-approve" }
  }
  if (-not [Forge.Win32]::IsWindow($fg)) {
    return @{ ok = $false; reason = 'target window no longer exists: call desktop_capture to re-capture and re-approve' }
  }
  $pid2 = 0
  [void][Forge.Win32]::GetWindowThreadProcessId($fg, [ref]$pid2)
  if ($pid2 -ne $expectedPid) {
    return @{ ok = $false; reason = 'target process changed: call desktop_capture to re-capture and re-approve' }
  }
  if ($expectedStartTime -gt 0) {
    $proc = Get-Process -Id $expectedPid -EA SilentlyContinue
    if ($null -eq $proc) {
      return @{ ok = $false; reason = 'target process no longer running: call desktop_capture to re-capture and re-approve' }
    }
    $curStart = -1
    try { $curStart = ([DateTimeOffset]$proc.StartTime).ToUnixTimeMilliseconds() } catch {}
    if ($curStart -ne $expectedStartTime) {
      return @{ ok = $false; reason = 'target process identity changed (possible pid reuse): call desktop_capture to re-capture and re-approve' }
    }
  }
  if ([Forge.Win32]::IsIconic($fg)) {
    return @{ ok = $false; reason = 'target window is minimized: restore it, then call desktop_capture to re-capture' }
  }
  # No input-desktop (UAC/lock screen) check: GetUserObjectInformation returned
  # garbled names on some systems. The TS wrapper's approval is the gate.
  if ($point) {
    $pt = New-Object Forge.POINT
    $pt.x = [int]$point.x; $pt.y = [int]$point.y
    $wp = [Forge.Win32]::WindowFromPoint($pt)
    $root = [Forge.Win32]::GetAncestor($wp, $GA_ROOT)
    if ($root -ne $expectedPtr) {
      return @{ ok = $false; reason = "point is over another window ('$(Get-WindowText $root)'), not the target: re-capture so the target is on top" }
    }
  }
  return @{ ok = $true }
}
function Test-KeyboardFocus([IntPtr]$target) {
  if ([Forge.Win32]::GetForegroundWindow() -ne $target) { return @{ ok = $false; reason = 'target is not foreground: call desktop_focus_window, then re-capture' } }
  $pid2 = 0
  $tid = [Forge.Win32]::GetWindowThreadProcessId($target, [ref]$pid2)
  $gi = New-Object Forge.GUITHREADINFO
  $gi.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type]'Forge.GUITHREADINFO')
  if (-not [Forge.Win32]::GetGUIThreadInfo($tid, [ref]$gi)) { return @{ ok = $false; reason = 'GetGUIThreadInfo failed' } }
  if ($gi.hwndFocus -eq [IntPtr]::Zero) { return @{ ok = $false; reason = 'target has no keyboard focus: click inside its text area first, then retry' } }
  if ([Forge.Win32]::GetAncestor($gi.hwndFocus, 2) -ne $target) { return @{ ok = $false; reason = 'keyboard focus is outside the target window: re-capture so the target is on top' } }
  if (($gi.flags -band 0x4) -ne 0) { return @{ ok = $false; reason = 'target is in menu mode: press Escape, then retry' } }
  $sb = New-Object System.Text.StringBuilder 128
  [void][Forge.Win32]::GetClassName($gi.hwndFocus, $sb, 128)
  return @{ ok = $true; focusClass = $sb.ToString(); focusHwnd = "$($gi.hwndFocus.ToInt64())" }
}
function Get-Exp($req) {
  return @{ hwnd = "$($req.expected_hwnd)"; pid = [int]$req.expected_pid; start_time = [long]$req.expected_start_time }
}
function Invoke-Op($req) {
  switch ($req.op) {
    'list_windows' { return @{ ok = $true; windows = (Get-AllWindows) } }
    'find_window' {
      $w = Find-Window $req.title $req.window_id
      if (-not $w) { return @{ ok = $false; reason = "window not found: call desktop_windows to list targets" } }
      return @{ ok = $true; window = $w }
    }
    'focus_window' {
      $w = Find-Window $req.title $req.window_id
      if (-not $w) { return @{ ok = $false; reason = "window not found: call desktop_windows to list targets" } }
      $h = [IntPtr]$w.id
      $focusResult = Focus-Window $h
      if ($focusResult -eq 'refused_focus_lock') {
        # R6 (owner option A): the Windows focus lock lifts once the user stops
        # moving the mouse or typing. Wait for 3 s of idle (at most 20 s), then
        # retry the focus sequence ONCE; if it still refuses, today's refusal
        # returns unchanged. A UIPI failure inside Focus-Window throws at once,
        # so it never sits through the 20 s wait.
        if (Wait-UserIdle 3000 20000) { $focusResult = Focus-Window $h }
      }
      if ($focusResult -eq 'refused_focus_lock') { return @{ ok = $false; reason = 'Windows refused to focus the target (focus lock): ask the user to click the window once, then retry' } }
      if ($focusResult -eq 'ok' -or $focusResult -eq 'ok_attached' -or $focusResult -eq 'ok_input') {
        Start-Sleep -Milliseconds 200
        $foreground = [Forge.Win32]::GetForegroundWindow()
        if ($foreground -ne $h) {
          $foregroundInfo = if ($foreground -eq [IntPtr]::Zero) {
            @{ id = '0'; title = '' }
          } else {
            @{ id = $foreground.ToString(); title = (Get-WindowText $foreground) }
          }
          return @{ ok = $true; focus = 'moved'; window = (Get-WindowInfo $h); foreground = $foregroundInfo }
        }
        if (-not [Forge.Win32]::IsWindowEnabled($h)) {
          $popup = [Forge.Win32]::GetWindow($h, 6)
          if ($popup -eq [IntPtr]::Zero) {
            $lastActivePopup = [Forge.Win32]::GetLastActivePopup($h)
            if ($lastActivePopup -ne $h) { $popup = $lastActivePopup }
          }
          $popupInfo = if ($popup -eq [IntPtr]::Zero) {
            @{ id = '0'; title = '' }
          } else {
            @{ id = $popup.ToString(); title = (Get-WindowText $popup) }
          }
          return @{ ok = $true; focus = 'disabled'; window = (Get-WindowInfo $h); popup = $popupInfo }
        }
      }
      return @{ ok = $true; focus = $focusResult; window = (Get-WindowInfo $h) }
    }
    'sleep' { Start-Sleep -Milliseconds ([int]$req.ms); return @{ ok = $true } }
    # Diagnostic only (plan Phase 2 item 1): proves the stdin bytes survived
    # decoding WITHOUT any OS input, so the UTF-8 boundary is testable on a
    # machine with no desktop interaction. It never reaches SendInput and needs
    # no approved target, which is why it sits above the target-checked default
    # branch. It exists to fail loudly if the encoding fix regresses.
    'echo' {
      $text = if ($null -eq $req.text) { '' } else { "$($req.text)" }
      return @{ ok = $true; text = $text; utf16_length = $text.Length; codepoints = (Get-CodePoints $text) }
    }
    'release_all' { Send-ReleaseAll; return @{ ok = $true } }
    'dispose' { Send-ReleaseAll; return @{ ok = $true; dispose = $true } }
    # R3/Neon fix 5: releasing held input is a safety release, not new input
    # injection, so key_up and mouse_up sit ABOVE the Test-Target gate: a
    # holdKey cancelled from Forge moves focus away, and the key must still go
    # up. The identity fields the TS wrapper sends are ignored here.
    'key_up' {
      # `$requested`, not `$keys`: PowerShell names are case-insensitive, so
      # `$keys` would shadow the script-scope `$KEYS` table read in Resolve-Key.
      $requested = @($req.keys)
      foreach ($k in $requested) {
        $key = "$k"
        $d = Resolve-Key $key
        Send-Inputs @((New-KeyInput $key $true))
        [void]$script:heldKeys.Remove($d)
      }
      return @{ ok = $true } + (Get-ForegroundInfo)
    }
    'mouse_up' {
      $btn = if ($req.button) { "$($req.button)" } else { 'left' }
      if (@('left', 'right', 'middle') -notcontains $btn) { return @{ ok = $false; reason = "mouse_up: button must be left, right or middle (got '$btn')" } }
      Send-Button $false $btn
      if ($script:heldButton -eq $btn) { $script:heldButton = '' }
      return @{ ok = $true } + (Get-ForegroundInfo)
    }
    # R7: read-only position/region reads, like `capture` — no expected-target
    # gate and no identity fields. The cursor read is physical pixels; the TS
    # wrapper converts it into the capture's space with fromPhysical.
    'cursor_position' {
      $cursor = New-Object Forge.POINT
      if (-not [Forge.Win32]::GetCursorPos([ref]$cursor)) { return @{ ok = $false; reason = 'could not read the cursor position' } }
      return @{ ok = $true; x = [int]$cursor.x; y = [int]$cursor.y }
    }
    # R7: a screen region in PHYSICAL pixels (the TS wrapper converts from the
    # capture's space), cropped BEFORE New-ResizedPng so the returned image
    # keeps the region's detail. Read-only and auto-approved, like capture.
    'zoom' {
      $x0 = [int]$req.x0; $y0 = [int]$req.y0; $x1 = [int]$req.x1; $y1 = [int]$req.y1
      if ($x1 -le $x0 -or $y1 -le $y0) { return @{ ok = $false; reason = "zoom: region must satisfy x1 > x0 and y1 > y0 (got $x0,$y0,$x1,$y1)" } }
      $cap = Capture-Region $x0 $y0 ($x1 - $x0) ($y1 - $y0)
      return @{ ok = $true; png_base64 = $cap.png_base64; capture_width = $cap.capture_width; capture_height = $cap.capture_height
        image_width = $cap.image_width; image_height = $cap.image_height; origin = $cap.origin; dpi_scale = $cap.dpi_scale }
    }
    'foreground' {
      $fg = Get-ForegroundInfo
      return @{ ok = $true; hwnd = $fg.hwnd; pid = $fg.pid; title = $fg.title }
    }
    'capture' {
      if ($req.kind -eq 'window') {
        $w = Find-Window $req.title $null
        if (-not $w) { return @{ ok = $false; reason = 'window not found: call desktop_windows to list targets' } }
        $cap = Capture-Window ([IntPtr]$w.id)
        $info = Get-WindowInfo ([IntPtr]$w.id)
        return @{ ok = $true; png_base64 = $cap.png_base64; capture_width = $cap.capture_width; capture_height = $cap.capture_height; image_width = $cap.image_width; image_height = $cap.image_height
          origin = $cap.origin; dpi_scale = $cap.dpi_scale; hwnd = $w.id; pid = $info.pid; rect = $info.rect
          process_start_time = $info.process_start_time; title = $w.title; class = $w.class; process_name = $info.process_name }
      }
      $cap = Get-MonitorCapture ([int]$req.index)
      return @{ ok = $true; png_base64 = $cap.png_base64; capture_width = $cap.capture_width; capture_height = $cap.capture_height; image_width = $cap.image_width; image_height = $cap.image_height
        origin = $cap.origin; dpi_scale = $cap.dpi_scale; monitor_index = $cap.monitor_index
        monitor_count = $cap.monitor_count; monitor_device = $cap.monitor_device
        hwnd = $null; pid = $null; process_start_time = $null
        title = $cap.title; class = ''; process_name = '' }
    }
    default {
      $exp = Get-Exp $req
      $chk = Test-Target $exp.hwnd $exp.pid $exp.start_time $null
      if (-not $chk.ok) { return $chk }
      $fg = Get-ForegroundInfo
      switch ($req.op) {
        'move' { Send-AbsoluteMove $req.x $req.y; return @{ ok = $true } + $fg }
        'click' {
          $btn = if ($req.button) { "$($req.button)" } else { 'left' }
          if (@('left', 'right', 'middle') -notcontains $btn) { return @{ ok = $false; reason = "click: button must be left, right or middle (got '$btn')" } }
          $clicks = if ($req.clicks) { [int]$req.clicks } else { 1 }
          if ($clicks -lt 1 -or $clicks -gt 3) { return @{ ok = $false; reason = "click: clicks must be 1, 2 or 3 (got $clicks)" } }
          # Two statements, not `if`-as-expression: an empty array emitted as
          # statement output is unrolled to nothing, so the assignment captures
          # $null — and Send-ModifierChord would send it as one blank key name.
          $mods = @()
          if ($null -ne $req.modifiers) { $mods = @($req.modifiers) }
          foreach ($n in $mods) { $null = Resolve-Key "$n" }
          # R7: no coordinate means click at the CURRENT cursor. The cursor is
          # read before the gate, so Test-Target checks the point the click will
          # really land on, and the pre-click position is echoed as the aim so
          # the TS wrapper can still report whether the landing matched.
          # `$cx`/`$cy`, not `$req.x`/`$req.y`: $req is a ConvertFrom-Json
          # PSCustomObject with no x/y when at_cursor is true, and assigning a
          # missing property throws under ErrorActionPreference Stop.
          $cx = [int]$req.x; $cy = [int]$req.y
          $aim = $null
          if ($req.at_cursor -eq $true) {
            $preCursor = New-Object Forge.POINT
            if (-not [Forge.Win32]::GetCursorPos([ref]$preCursor)) { return @{ ok = $false; reason = 'could not read the cursor position' } }
            $cx = [int]$preCursor.x; $cy = [int]$preCursor.y
            $aim = @{ x = $cx; y = $cy }
          }
          $chk2 = Test-Target $exp.hwnd $exp.pid $exp.start_time @{ x = $cx; y = $cy }
          if (-not $chk2.ok) { return $chk2 }
          # A click that lands on a label, a border or stale coordinates changes
          # nothing, and this op used to report ok either way. Read the focused
          # control before and after, and where the cursor really landed, so the
          # tool can say what the click did instead of claiming it did something.
          $focusBefore = Test-KeyboardFocus ([IntPtr]$exp.hwnd)
          # R10: modifiers are held only for this click — down before the button,
          # up after it, released even when the click throws.
          Send-ModifierChord $mods $false
          try {
            Send-AbsoluteMove $cx $cy
            for ($i = 0; $i -lt $clicks; $i++) {
              Send-Button $true $btn
              Start-Sleep -Milliseconds 30
              Send-Button $false $btn
              if ($i -lt ($clicks - 1)) { Start-Sleep -Milliseconds 40 }
            }
          } finally {
            Send-ModifierChord $mods $true
          }
          # The app applies focus asynchronously; without this the reply can
          # report the pre-click control as the post-click one.
          Start-Sleep -Milliseconds 50
          $focusAfter = Test-KeyboardFocus ([IntPtr]$exp.hwnd)
          $cursor = New-Object Forge.POINT
          # The HWND is the identity; the class is only what to call it. Word's
          # "Find what" and "Replace with" are both Edit controls, so class alone
          # cannot tell a moved caret from a click that did nothing.
          $reply = @{ ok = $true
            focus_before = $focusBefore.focusClass
            focus_after = $focusAfter.focusClass
            focus_before_hwnd = $focusBefore.focusHwnd
            focus_after_hwnd = $focusAfter.focusHwnd
            focus_reason = $focusAfter.reason }
          # A failed read must stay absent, not become (0,0): a zero would tell the
          # model its capture is stale when the truth is that nothing could be read.
          if ([Forge.Win32]::GetCursorPos([ref]$cursor)) {
            $reply.cursor_x = [int]$cursor.x; $reply.cursor_y = [int]$cursor.y
          }
          if ($aim) { $reply.aim_x = $aim.x; $reply.aim_y = $aim.y }
          $reply + $fg
        }
        'drag' {
          $chkFrom = Test-Target $exp.hwnd $exp.pid $exp.start_time @{ x = $req.from_x; y = $req.from_y }
          if (-not $chkFrom.ok) { return $chkFrom }
          # R8: the destination is checked BEFORE the button goes down, so a
          # drag that would end over another window refuses without pressing.
          $chkTo = Test-Target $exp.hwnd $exp.pid $exp.start_time @{ x = $req.to_x; y = $req.to_y }
          if (-not $chkTo.ok) { return $chkTo }
          Invoke-Drag $req.from_x $req.from_y $req.to_x $req.to_y $req.modifiers
          return @{ ok = $true } + $fg
        }
        'scroll' {
          # Two statements, not `if`-as-expression: an empty array emitted as
          # statement output is unrolled to nothing, so the assignment captures
          # $null — and Send-ModifierChord would send it as one blank key name.
          $mods = @()
          if ($null -ne $req.modifiers) { $mods = @($req.modifiers) }
          foreach ($n in $mods) { $null = Resolve-Key "$n" }
          # R7: no coordinate means scroll at the CURRENT cursor, gated there.
          # `$cx`/`$cy`, not `$req.x`/`$req.y`: $req is a ConvertFrom-Json
          # PSCustomObject with no x/y when at_cursor is true (Neon fix 2).
          $cx = [int]$req.x; $cy = [int]$req.y
          if ($req.at_cursor -eq $true) {
            $preCursor = New-Object Forge.POINT
            if (-not [Forge.Win32]::GetCursorPos([ref]$preCursor)) { return @{ ok = $false; reason = 'could not read the cursor position' } }
            $cx = [int]$preCursor.x; $cy = [int]$preCursor.y
          }
          $chk2 = Test-Target $exp.hwnd $exp.pid $exp.start_time @{ x = $cx; y = $cy }
          if (-not $chk2.ok) { return $chk2 }
          Send-AbsoluteMove $cx $cy
          # R10: modifiers held only for this scroll, released even on error.
          Send-ModifierChord $mods $false
          try {
            $dy = [int]$req.delta_y; $dx = [int]$req.delta_x
            # WHEEL: positive = away from the user (up), so negate — the tool contract
            # is "positive delta_y scrolls down". HWHEEL: positive = right, as-is.
            if ($dy -ne 0) { Send-Inputs @((New-MouseInput 0 0 0x0800 (-$dy * 120))) }  # MOUSEEVENTF_WHEEL
            if ($dx -ne 0) { Send-Inputs @((New-MouseInput 0 0 $MOUSEEVENTF_HWHEEL ($dx * 120))) }
          } finally {
            Send-ModifierChord $mods $true
          }
          return @{ ok = $true } + $fg
        }
        'type' {
          $text = "$($req.text)"
          $focusClass = ''
          $chunk = 32
          for ($s = 0; $s -lt $text.Length; $s += $chunk) {
            $chk2 = Test-Target $exp.hwnd $exp.pid $exp.start_time $null
            if (-not $chk2.ok) { return $chk2 }
            $kf = Test-KeyboardFocus ([IntPtr]$exp.hwnd)
            if (-not $kf.ok) { return $kf }
            $focusClass = $kf.focusClass
            $end = [Math]::Min($s + $chunk, $text.Length)
            # Send one character (down+up pair) per SendInput with a short
            # settle delay: batching many KEYEVENTF_UNICODE events into one
            # SendInput burst causes TSF/RichEditD2DPT to coalesce or drop
            # queued VK_PACKET wScan values and lag behind the tool reply.
            for ($i = $s; $i -lt $end; $i++) {
              try {
                Send-Inputs @((New-UnicodeInput $text[$i] $false), (New-UnicodeInput $text[$i] $true))
              } catch {
                $origErr = $_.Exception.Message
                if ($origErr -match 'sent 1 of 2') {
                  $relErr = $null
                  try {
                    Send-Inputs @((New-UnicodeInput $text[$i] $true))
                  } catch {
                    $relErr = $_.Exception.Message
                  }
                  if ($relErr) {
                    throw "$origErr (character down was sent and its up failed; release also failed: $relErr)"
                  }
                  throw "$origErr (character down was sent and its up failed; best-effort key-up succeeded)"
                }
                throw
              }
              if ($i -lt ($text.Length - 1)) { Start-Sleep -Milliseconds 4 }
            }
          }
          return @{ ok = $true; focusClass = $focusClass } + $fg
        }
        'press' {
          # `$requested`, not `$keys`: PowerShell names are case-insensitive, so
          # `$keys` would shadow the script-scope `$KEYS` table read below.
          $requested = @($req.keys)
          $kf = Test-KeyboardFocus ([IntPtr]$exp.hwnd)
          if (-not $kf.ok) { return $kf }
          $repeat = 1
          if ($null -ne $req.repeat) { $repeat = [int]$req.repeat }
          if ($repeat -lt 1 -or $repeat -gt 100) { return @{ ok = $false; reason = "press: repeat must be 1-100 (got $repeat)" } }
          # Every name resolves BEFORE any input is sent (R9): the refusal keeps
          # the `unknown key '<k>'` prefix and names the supported families.
          # PowerShell hashtables are case-insensitive, so no lowercasing here.
          $names = New-Object System.Collections.ArrayList
          foreach ($k in $requested) {
            $key = "$k"
            if (-not $script:KEYS.ContainsKey($key)) { return @{ ok = $false; reason = (Get-UnknownKeyReason $k) } }
            [void]$names.Add($key)
          }
          for ($r = 0; $r -lt $repeat; $r++) {
            # Step key-downs and key-ups one by one so modifiers settle in the
            # target thread's keyboard state before the chord key goes down/up.
            # Track every key whose down was sent so any failure releases them in
            # reverse order before replying { ok = $false }.
            $downVks = New-Object System.Collections.ArrayList
            try {
              for ($i = 0; $i -lt $names.Count; $i++) {
                Send-Inputs @((New-KeyInput $names[$i] $false))
                [void]$downVks.Add($names[$i])
                if ($i -lt ($names.Count - 1)) { Start-Sleep -Milliseconds 10 }
              }
              Start-Sleep -Milliseconds 30
              for ($i = $names.Count - 1; $i -ge 0; $i--) {
                Send-Inputs @((New-KeyInput $names[$i] $true))
                [void]$downVks.RemoveAt($downVks.Count - 1)
                if ($i -gt 0) { Start-Sleep -Milliseconds 10 }
              }
            } catch {
              $origErr = $_.Exception.Message
              $relErrors = New-Object System.Collections.ArrayList
              for ($j = $downVks.Count - 1; $j -ge 0; $j--) {
                try {
                  Send-Inputs @((New-KeyInput $downVks[$j] $true))
                } catch {
                  [void]$relErrors.Add("key $($downVks[$j]): $($_.Exception.Message)")
                }
              }
              if ($relErrors.Count -gt 0) {
                throw "$origErr; also failed to release held keys: $($relErrors -join '; ')"
              }
              throw $origErr
            }
          }
          return @{ ok = $true; focusClass = $kf.focusClass } + $fg
        }
        # R3/R4: held-input primitives. key_down steps the chord like press but
        # leaves the keys down; non-modifier descriptors are tracked so
        # Send-ReleaseAll (or the one-shot child) can release them after a crash.
        'key_down' {
          # `$requested`, not `$keys`: PowerShell names are case-insensitive, so
          # `$keys` would shadow the script-scope `$KEYS` table read below.
          $requested = @($req.keys)
          $kf = Test-KeyboardFocus ([IntPtr]$exp.hwnd)
          if (-not $kf.ok) { return $kf }
          # R9/Neon fix 4: every name resolves BEFORE any input is sent, and a
          # failed send releases the already-sent downs in reverse order, so no
          # key is stranded down when one name or one SendInput fails.
          $names = New-Object System.Collections.ArrayList
          $descriptors = New-Object System.Collections.ArrayList
          foreach ($k in $requested) {
            $key = "$k"
            if (-not $script:KEYS.ContainsKey($key)) { return @{ ok = $false; reason = (Get-UnknownKeyReason $k) } }
            [void]$names.Add($key)
            [void]$descriptors.Add($script:KEYS[$key])
          }
          $sentNames = New-Object System.Collections.ArrayList
          $sentDescs = New-Object System.Collections.ArrayList
          try {
            for ($i = 0; $i -lt $names.Count; $i++) {
              Send-Inputs @((New-KeyInput $names[$i] $false))
              [void]$sentNames.Add($names[$i])
              [void]$sentDescs.Add($descriptors[$i])
              # R4: track NON-modifier keys only — the modifier sweep in
              # Send-ReleaseAll already releases those via GetAsyncKeyState.
              $d = $descriptors[$i]
              $vk = if ($d.Contains('vk')) { [int]$d['vk'] } else { 0 }
              if ($MODIFIER_VKS -notcontains $vk -and -not $script:heldKeys.Contains($d)) {
                [void]$script:heldKeys.Add($d)
              }
            }
          } catch {
            $origErr = $_.Exception.Message
            $relErrors = New-Object System.Collections.ArrayList
            for ($j = $sentNames.Count - 1; $j -ge 0; $j--) {
              try {
                Send-Inputs @((New-KeyInput $sentNames[$j] $true))
              } catch {
                [void]$relErrors.Add("key $($sentNames[$j]): $($_.Exception.Message)")
              }
              # A rolled-back down must not stay tracked for Send-ReleaseAll.
              $d = $sentDescs[$j]
              $vk = if ($d.Contains('vk')) { [int]$d['vk'] } else { 0 }
              if ($MODIFIER_VKS -notcontains $vk) { [void]$script:heldKeys.Remove($d) }
            }
            if ($relErrors.Count -gt 0) {
              throw "$origErr; also failed to release held keys: $($relErrors -join '; ')"
            }
            throw $origErr
          }
          return @{ ok = $true; focusClass = $kf.focusClass } + $fg
        }
        # R7: mouse_down acts at the CURRENT cursor — no coordinates. The gate
        # reads the cursor first, so Test-Target checks the point the button
        # will really press over. The matching release (mouse_up) sits above
        # the gate beside key_up and release_all (Neon fix 5).
        'mouse_down' {
          $btn = if ($req.button) { "$($req.button)" } else { 'left' }
          if (@('left', 'right', 'middle') -notcontains $btn) { return @{ ok = $false; reason = "mouse_down: button must be left, right or middle (got '$btn')" } }
          $cursor = New-Object Forge.POINT
          if (-not [Forge.Win32]::GetCursorPos([ref]$cursor)) { return @{ ok = $false; reason = 'could not read the cursor position' } }
          $chk2 = Test-Target $exp.hwnd $exp.pid $exp.start_time @{ x = $cursor.x; y = $cursor.y }
          if (-not $chk2.ok) { return $chk2 }
          Send-Button $true $btn
          $script:heldButton = $btn
          return @{ ok = $true } + $fg
        }
        default { return @{ ok = $false; reason = "unknown op '$($req.op)'" } }
      }
    }
  }
}
# One-shot release-all mode (B3 backstop): the TS wrapper spawns this after a
# kill if the long-lived driver was unresponsive, so a held button/key is
# released system-wide even though the owning process is gone. Kept BEFORE the
# stdin reader is constructed, so one-shot mode never opens the input stream.
if ($args -contains '-ReleaseAll') {
  try { Send-ReleaseAll } catch { [Console]::Error.WriteLine("desktop driver: $($_.Exception.Message)"); exit 5 }
  # R4: a crashed child's held scan-only keys (wVk=0) have no VK for the OS
  # sweep above, so the transport names them here (space-joined — key names
  # never contain a space). A failed named release is swallowed: the sweep
  # already ran and would have exited 5 for the same UIPI block.
  $hkIndex = [array]::IndexOf($args, '-HeldKeys')
  if ($hkIndex -ge 0 -and ($hkIndex + 1) -lt $args.Count) {
    foreach ($name in "$($args[$hkIndex + 1])".Split(' ')) {
      $n = $name.Trim()
      if ($n -eq '') { continue }
      try { Send-Inputs @((New-KeyInput $n $true)) } catch { }
    }
  }
  exit 0
}

# --- stdin: strict UTF-8 decoding (plan Phase 2 item 1; report §3.10) ---
# [Console]::In decodes a REDIRECTED pipe using the console's input code page,
# which on Windows PowerShell 5.1 is the OEM page (437/932/1253 ...), not UTF-8,
# and this script never set an input decoder at all. The TS wrapper writes UTF-8
# bytes, so every non-ASCII character in a `type` request arrived as mojibake --
# the corruption §3.10 measured on the live desktop, which no amount of
# SendInput correctness could fix because the text was already wrong by then.
# Reading the raw stream through an explicit StreamReader built with
# UTF8Encoding($false, $true) fixes the decode at the boundary and makes
# INVALID UTF-8 an exception rather than a silent U+FFFD, so a broken request is
# refused instead of typed as replacement characters.
$StdinReader = New-Object System.IO.StreamReader(
  [Console]::OpenStandardInput(),
  (New-Object System.Text.UTF8Encoding($false, $true)))

$stdinBroken = $false
try {
  while (($line = $StdinReader.ReadLine()) -ne $null) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $req = $null
    try { $req = $line | ConvertFrom-Json } catch {
      Write-Response @{ id = 'unknown'; ok = $false; error = "bad JSON: $($_.Exception.Message)" }
      continue
    }
    try { Write-Response (@{ id = $req.id } + (Invoke-Op $req)) } catch {
      Write-Response @{ id = $req.id; ok = $false; error = $_.Exception.Message }
    }
  }
} catch {
  # A strict decode failure means the byte stream cannot be read at all, so the
  # line framing is untrustworthy and no request can be answered. Say so on
  # stderr (the TS transport keeps the tail and names it in the exit error),
  # then fall through to release-all: an undecodable stream may have arrived
  # mid-input, and leaving a key or button held is the worse failure.
  $stdinBroken = $true
  [Console]::Error.WriteLine("desktop driver: stdin is not valid UTF-8 ($($_.Exception.Message))")
}
try { Send-ReleaseAll } catch {
  [Console]::Error.WriteLine("desktop driver: $($_.Exception.Message)")
  exit 5
}
if ($stdinBroken) { exit 4 }
exit 0
