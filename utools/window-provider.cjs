const { execFile } = require("node:child_process");
const { VISIBLE_WINDOWS_CSHARP, winWorker } = require("./win-worker.cjs");

const MAC_JXA = String.raw`
ObjC.import('Cocoa');
function run() {
  const options = $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements;
  const raw = $.CGWindowListCopyWindowInfo(options, $.kCGNullWindowID);
  const pids = [];
  const count = Number($.CFArrayGetCount(raw));
  for (let index = 0; index < count; index++) {
    const window = ObjC.castRefToObject($.CFArrayGetValueAtIndex(raw, index));
    const pid = Number(window.objectForKey($('kCGWindowOwnerPID')).js);
    const layer = Number(window.objectForKey($('kCGWindowLayer')).js);
    const alpha = Number(window.objectForKey($('kCGWindowAlpha')).js);
    const bounds = ObjC.deepUnwrap(window.objectForKey($('kCGWindowBounds'))) || {};
    if (Number.isInteger(pid) && pid > 0 && layer === 0 && alpha > 0 &&
        Number(bounds.Width) > 1 && Number(bounds.Height) > 1) pids.push(pid);
  }
  return JSON.stringify([...new Set(pids)]);
}`;

// 单次执行版：只有注入了自定义 execFile（测试）时才用；正常运行走常驻采集进程，不用每次编译。
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type @'" + VISIBLE_WINDOWS_CSHARP + "'@",
  "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
  "[GooseVisibleWindows]::GetPids() | ConvertTo-Json -Compress",
].join("\n");

function parsePidJson(text) {
  const value = JSON.parse(String(text || "null"));
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return [...new Set(list.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))];
}

function run(execFileImpl, command, args, options) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, options, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

async function getVisibleWindowPids(platform = process.platform, execFileImpl = execFile) {
  if (platform === "darwin") {
    const stdout = await run(execFileImpl, "/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_JXA], {
      encoding: "utf8", timeout: 2000, maxBuffer: 2 * 1024 * 1024,
    });
    return parsePidJson(stdout);
  }
  if (platform === "win32") {
    if (execFileImpl === execFile) return parsePidJson(await winWorker().request("windows", "", 8000));
    const stdout = await run(execFileImpl, "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], {
      encoding: "utf8", timeout: 3000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    });
    return parsePidJson(stdout);
  }
  throw Object.assign(new Error("visible windows unsupported on this platform"), { code: "UNSUPPORTED" });
}

module.exports = { MAC_JXA, WINDOWS_SCRIPT, parsePidJson, getVisibleWindowPids };
