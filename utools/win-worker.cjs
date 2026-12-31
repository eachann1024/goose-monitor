/* Windows 常驻采集进程。
   怎么跑：preload 第一次要数据时拉起一个 PowerShell，之后每次采集只往它的标准输入写一行、
   读回一行，省掉每 2 秒重开 PowerShell 和重新编译 C# 的开销；闲置一分钟自动退出。
   一行请求：`编号<TAB>命令<TAB>参数`；一行应答：`编号<TAB>1或0<TAB>结果`。
   命令：procs（进程表）、windows（有可见窗口的 PID）、icons（exe 图标，参数是 base64 的 JSON 路径数组）。
   closeSelected 仅接受内部生成的 base64 JSON 快照，逐 PID 返回托管状态或错误。
   procs 的结果：采样时刻，后面每个进程一段（段之间 0x1E，段内字段之间 0x1F），
   字段依次是 pid、父 pid、启动时间、内存字节、累计 CPU 时间（100 纳秒）、进程名、exe 路径、命令行。 */
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

// 枚举有可见窗口的进程：排除最小化、零尺寸和被 DWM 隐藏（cloaked）的窗口。
const VISIBLE_WINDOWS_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class GooseVisibleWindows {
  const int DWMWA_CLOAKED = 14;
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out int value, int size);
  public static uint[] GetPids() {
    var found = new HashSet<uint>();
    EnumWindows((hWnd, _) => {
      if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
      RECT r; if (!GetWindowRect(hWnd, out r) || r.Right-r.Left <= 1 || r.Bottom-r.Top <= 1) return true;
      int cloaked = 0; if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
      uint pid; GetWindowThreadProcessId(hWnd, out pid); if (pid > 0) found.Add(pid);
      return true;
    }, IntPtr.Zero);
    var result = new uint[found.Count]; found.CopyTo(result); return result;
  }
}
`;

function hashText(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// 编译好的窗口枚举 DLL 放临时目录，下次拉起常驻进程直接加载，不用再等编译。
const WINDOWS_DLL = path.join(os.tmpdir(), "goose-monitor-windows-" + hashText(VISIBLE_WINDOWS_CSHARP) + ".dll");

const WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding($false)
$stdout = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true
$stdin = New-Object IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$windowsSource = @'
__CSHARP__
'@
$windowsDll = '__DLL__'
$windowsReady = $false
$drawingReady = $false
$genericIcon = $null
$searcher = $null
$fieldSep = [string][char]31
$recordSep = [string][char]30
function Get-IconBase64([string]$file) {
  $icon = [Drawing.Icon]::ExtractAssociatedIcon($file)
  if (-not $icon) { return '' }
  try {
    $bitmap = $icon.ToBitmap()
    try {
      $stream = New-Object IO.MemoryStream
      $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
      return [Convert]::ToBase64String($stream.ToArray())
    } finally { $bitmap.Dispose() }
  } finally { $icon.Dispose() }
}
while ($true) {
  $line = $stdin.ReadLine()
  if ($line -eq $null) { break }
  $parts = $line.Split([char]9)
  $id = $parts[0]
  try {
    $body = ''
    if ($parts[1] -eq 'procs') {
      if (-not $searcher) {
        $searcher = New-Object Management.ManagementObjectSearcher('SELECT ProcessId,ParentProcessId,CreationDate,WorkingSetSize,ExecutablePath,Name,CommandLine,KernelModeTime,UserModeTime FROM Win32_Process')
      }
      $text = New-Object Text.StringBuilder
      [void]$text.Append([DateTime]::UtcNow.Ticks)
      foreach ($p in $searcher.Get()) {
        $fields = @(
          [string]$p['ProcessId'], [string]$p['ParentProcessId'], [string]$p['CreationDate'], [string]$p['WorkingSetSize'],
          [string]([uint64]$p['KernelModeTime'] + [uint64]$p['UserModeTime']),
          (([string]$p['Name']) -replace '[\x00-\x1f]', ' '), (([string]$p['ExecutablePath']) -replace '[\x00-\x1f]', ' '),
          (([string]$p['CommandLine']) -replace '[\x00-\x1f]', ' ')
        )
        [void]$text.Append($recordSep).Append($fields -join $fieldSep)
      }
      $body = $text.ToString()
    } elseif ($parts[1] -eq 'closeSelected') {
      $request = ConvertFrom-Json ($utf8.GetString([Convert]::FromBase64String($parts[2])))
      $services = @(Get-WmiObject -Class Win32_Service -Filter 'ProcessId > 0')
      $results = foreach ($target in $request.targets) {
        $number = [int]$target.pid
        $proc = $null
        try {
          if ($number -le 4 -or $number -eq $PID) { throw 'Protected PID' }
          $proc = [Diagnostics.Process]::GetProcessById($number)
          # Keep a handle open while checking the WMI creation time and acting.
          $null = $proc.Handle
          $live = Get-WmiObject -Class Win32_Process -Filter ("ProcessId = " + $number)
          if ($proc.HasExited -or !$live -or $live.CreationDate -ne $target.startedAt -or
              !$live.ExecutablePath -or $live.ExecutablePath -ne $target.exe) { throw 'PID changed or path unavailable' }
          $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
          if ($live.GetOwnerSid().Sid -ne $identity.User.Value) { throw 'Process owner mismatch' }
          $owned = @($services | Where-Object { $_.ProcessId -eq $number })
          if ($owned.Count) {
            $service = $owned[0]
            $binary = ([string]$service.PathName).Trim().Trim('"')
            if ($request.systemOwned -or $owned.Count -ne 1 -or $service.ServiceType -ne 'Own Process' -or
                $service.StartName -ne $identity.Name -or !$service.AcceptStop -or $request.force -or
                $service.State -ne 'Running' -or $binary -ne $target.exe -or
                $service.Name -notmatch '^[a-z0-9_.-]+$' -or
                ($service.Name + ' ' + $service.DisplayName) -match $request.protectedPattern) {
              throw 'Shared, protected or unverified service'
            }
            $controller = Get-Service -Name $service.Name
            if ($controller.DependentServices.Count -or $proc.HasExited) { throw 'Dependent services or PID changed' }
            # SCM normal stop only. No forced dependent stops or startup/recovery changes.
            $code = $service.StopService().ReturnValue
            if ($code -ne 0) { throw ("Service stop failed: " + $code) }
            @{ pid=$number; managed=$true }
          } else {
            if ($proc.SessionId -eq 0) { throw 'Unverified background service' }
            if ($request.force) { $proc.Kill() } else { $null = $proc.CloseMainWindow() }
            @{ pid=$number; managed=$false }
          }
        } catch {
          @{ pid=$number; error=$_.Exception.Message }
        } finally {
          if ($proc) { $proc.Dispose() }
        }
      }
      $body = ConvertTo-Json -InputObject @($results) -Compress
    } elseif ($parts[1] -eq 'windows') {
      if (-not $windowsReady) {
        $loaded = $false
        if (Test-Path -LiteralPath $windowsDll) {
          try { Add-Type -Path $windowsDll; $loaded = $true } catch {}
        }
        if (-not $loaded) {
          try { Add-Type -TypeDefinition $windowsSource -OutputAssembly $windowsDll; Add-Type -Path $windowsDll }
          catch { Add-Type -TypeDefinition $windowsSource }
        }
        $windowsReady = $true
      }
      $body = '[' + ([GooseVisibleWindows]::GetPids() -join ',') + ']'
    } elseif ($parts[1] -eq 'icons') {
      if (-not $drawingReady) {
        Add-Type -AssemblyName System.Drawing
        # 没有自带图标的 exe 都会拿到同一张系统默认图，记下来当「没有图标」处理。
        try { $genericIcon = Get-IconBase64 (Join-Path $env:SystemRoot 'System32\svchost.exe') } catch {}
        $drawingReady = $true
      }
      $files = ConvertFrom-Json ($utf8.GetString([Convert]::FromBase64String($parts[2])))
      $icons = foreach ($file in @($files)) {
        $png = ''
        try { $png = Get-IconBase64 ([string]$file) } catch {}
        if ($png -eq $genericIcon) { $png = '' }
        '"' + $png + '"'
      }
      $body = '[' + (@($icons) -join ',') + ']'
    } else {
      throw 'unknown command'
    }
    $stdout.WriteLine($id + [char]9 + '1' + [char]9 + $body)
  } catch {
    $message = ([string]$_.Exception.Message) -replace '[\r\n\t]', ' '
    $stdout.WriteLine($id + [char]9 + '0' + [char]9 + $message)
  }
}
`.replace("__CSHARP__", () => VISIBLE_WINDOWS_CSHARP.trim()).replace("__DLL__", () => WINDOWS_DLL.replace(/'/g, "''"));

const IDLE_MS = 60 * 1000;

function createWinWorker(spawnImpl = spawn) {
  let child = null;
  let buffer = "";
  let seq = 0;
  let idleTimer = null;
  const pending = new Map(); // 编号 -> { resolve, reject, timer }

  function failAll(error) {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  }

  function stop() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    const current = child;
    child = null;
    buffer = "";
    if (current) {
      try { current.stdin.end(); } catch (_) {}
      try { current.kill(); } catch (_) {}
    }
  }

  function touchIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!pending.size) stop(); else touchIdle(); }, IDLE_MS);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  }

  function onData(chunk) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      const first = line.indexOf("\t");
      const second = line.indexOf("\t", first + 1);
      if (first < 0 || second < 0) continue;
      const item = pending.get(line.slice(0, first));
      if (!item) continue;
      pending.delete(line.slice(0, first));
      clearTimeout(item.timer);
      const body = line.slice(second + 1);
      if (line.slice(first + 1, second) === "1") item.resolve(body);
      else item.reject(new Error(body || "worker error"));
    }
  }

  function ensure() {
    if (child) return child;
    const started = spawnImpl("powershell.exe", [
      "-NoProfile", "-NoLogo", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-EncodedCommand", Buffer.from(WORKER_SCRIPT, "utf16le").toString("base64"),
    ], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    child = started;
    started.stdout.setEncoding("utf8");
    started.stdout.on("data", onData);
    const gone = (error) => {
      if (child !== started) return;
      child = null;
      buffer = "";
      failAll(error instanceof Error ? error : new Error("worker exited"));
    };
    started.on("error", gone);
    started.on("exit", () => gone());
    started.stdin.on("error", () => {});
    return started;
  }

  /** 发一条命令，等它那一行应答。超时说明常驻进程卡住了，杀掉，下次请求会重新拉起。 */
  function request(command, argument = "", timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let proc;
      try { proc = ensure(); } catch (error) { reject(error); return; }
      const id = String(++seq);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("worker timeout: " + command));
        stop();
        failAll(new Error("worker restarted"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      touchIdle();
      proc.stdin.write(id + "\t" + command + "\t" + argument + "\n");
    });
  }

  return { request, stop };
}

/** 把 procs 的一行应答拆成采样时刻和进程列表。时刻是 100 纳秒计数，超出普通数字精度，用 BigInt。 */
function parseProcs(body) {
  const records = String(body || "").split("\x1e");
  const now = BigInt(records[0] || "0");
  const list = [];
  for (let i = 1; i < records.length; i++) {
    const f = records[i].split("\x1f");
    const pid = Number(f[0]);
    if (!Number.isInteger(pid) || f.length !== 8) throw Error("Windows 进程采样不完整");
    list.push({
      pid, ppid: Number(f[1]) || 0, startedAt: f[2] || "",
      memMb: (Number(f[3]) || 0) / 1024 / 1024, cpuTime: Number(f[4]) || 0,
      name: f[5] || "", exe: f[6] || "", commandLine: f[7] || "",
    });
  }
  return { now, list };
}

/**
 * 用两次采样之间「累计 CPU 时间」的增量算占用率，结果按核数归一到 0-100。
 * 第一次采样没有上一次可比，全部记 0。两次采样挨得太近（不到 200 毫秒）时增量太小不准，
 * 沿用上次算出的值；基准至少隔 500 毫秒才往前挪，保证总有一段够长的时间窗可比。
 */
function createCpuTracker(cores) {
  let base = null; // { now, times: Map<键, 累计 CPU 时间> }
  let last = new Map();
  const keyOf = (p) => p.pid + ":" + p.startedAt;
  return function apply(now, list) {
    const elapsed = base ? Number(now - base.now) : 0;
    if (base && elapsed >= 2000000) {
      const next = new Map();
      for (const p of list) {
        const before = base.times.get(keyOf(p));
        const used = before == null ? 0 : Math.max(0, p.cpuTime - before);
        next.set(keyOf(p), Math.min(100, Math.round((used / elapsed / Math.max(1, cores)) * 1000) / 10));
      }
      last = next;
    }
    // PID 0 是「系统空闲进程」，它的 CPU 时间是没被用掉的部分，不算占用。
    for (const p of list) p.cpu = p.pid === 0 ? 0 : last.get(keyOf(p)) || 0;
    if (!base || elapsed >= 5000000) base = { now, times: new Map(list.map((p) => [keyOf(p), p.cpuTime])) };
    return list;
  };
}

let shared = null;
function winWorker() {
  if (!shared) shared = createWinWorker();
  return shared;
}

module.exports = { VISIBLE_WINDOWS_CSHARP, WORKER_SCRIPT, createWinWorker, winWorker, parseProcs, createCpuTracker };
