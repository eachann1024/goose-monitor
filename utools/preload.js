if (window.ztools) {
  window.utools = window.ztools
}

/* ProcKill uTools preload —— 在 Node 环境实现进程枚举 / 合并 / kill。
   暴露 window.gooseMonitor 给前端 bridge 调用。源码保持可读（uTools 审核要求，不混淆）。 */
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { inferRole, linuxExecutableFromCommand, findExecutableTreeRootPid, serviceDisplayName, macProcessFields, inheritBundleExecutables } = require("./process-role.cjs");
const {
  QUERY_PREF_KEY,
  QUERY_LEFT_AT_PREF_KEY,
  resolveEntryQuery,
  resolvePersistedQuery,
} = require("./plugin-state.cjs");
const { getVisibleWindowPids } = require("./window-provider.cjs");
const { collectNettop, probeNettop, aggregateNetworkUsage } = require("./network-provider.cjs");
const { probeGpu, collectGpuSnapshot } = require("./gpu-provider.cjs");
const { collectListenPorts, attachListenPorts } = require("./port-provider.cjs");

const execFileAsync = promisify(execFile);

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

// uTools 启动的 Node 进程常继承空 locale（LANG/LC_ALL 为空）。此时 BSD `ps` 会对进程名/路径里
// 的非 ASCII 字节做 vis(3) 转义，把「企业微信」(UTF-8 E4 BC 81…) 字面输出成 `M-dM-<M^A…`，
// 前端直接显示这串乱码。强制一个 UTF-8 locale 即可让 ps 原样透传 UTF-8 字节。
// mac 用一定存在的 en_US.UTF-8；Linux 用更通用的 C.UTF-8。Windows 走 PowerShell，不受影响。
const UNIX_ENV = IS_WIN ? process.env : {
  ...process.env,
  LC_ALL: IS_MAC ? "en_US.UTF-8" : "C.UTF-8",
  LANG: IS_MAC ? "en_US.UTF-8" : "C.UTF-8",
};

// 异步跑 shell 命令（不阻塞事件循环）。失败抛错由调用方兜底。
function shAsync(cmd, args, maxBuffer) {
  return execFileAsync(cmd, args, {
    encoding: "utf8",
    maxBuffer: maxBuffer || 32 * 1024 * 1024,
    timeout: 15000,
    env: UNIX_ENV,
  }).then((r) => r.stdout);
}

function monogramFor(name) {
  const cleaned = name.replace(/\.(app|exe)$/i, "").trim();
  const words = cleaned.split(/[\s\-_]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  const w = words[0] || cleaned;
  return w.slice(0, w.length >= 2 ? 2 : 1);
}
function appBundle(exe) {
  if (!exe) return null;
  const idx = exe.indexOf(".app/");
  if (idx >= 0) {
    const bundle = exe.slice(0, idx + 4);
    return { bundle, name: path.basename(bundle, ".app") };
  }
  if (exe.endsWith(".app")) return { bundle: exe, name: path.basename(exe, ".app") };
  return null;
}
function isSystemPath(exe, name) {
  if (!exe) return true;
  if (name === "kernel_task") return true;
  if (IS_WIN) return /\\windows\\/i.test(exe) || /\\system32\\/i.test(exe);
  // mac / linux 系统守护进程目录
  return exe.startsWith("/usr/sbin/") || exe.startsWith("/usr/libexec/") ||
    exe.startsWith("/sbin/") || exe.startsWith("/System/") ||
    exe.startsWith("/Library/") || exe.startsWith("/lib/") || exe.startsWith("/bin/");
}

// 判断进程路径是否属于图形应用。
// 关键：macOS 大量系统守护进程也住在 .app bundle 内（如 XProtect、liquiddetectiond、
// com.apple.* 的 XPC/扩展服务），但它们装在 /System/、/Library/、/usr/ 下，并非用户应用。
// 仅凭 .app 子串匹配会把系统服务误判为用户应用，故系统/库目录下的 .app 不参与前台应用判定。
function isGraphicalApp(exe) {
  if (!exe) return false;
  if (exe.includes(".app/") || exe.endsWith(".app")) {
    const inSystemDir = exe.startsWith("/System/") ||
      exe.startsWith("/Library/") || exe.startsWith("/usr/");
    return !inSystemDir;
  }
  if (IS_WIN) {
    const low = exe.toLowerCase();
    return low.includes("\\program files") ||
      (low.endsWith(".exe") && (low.includes("\\users\\") || low.includes("\\appdata\\")));
  }
  // Linux 图形应用常见安装位置，排除工具链/CLI 常驻的 .../bin/ 目录。
  const isToolchain = exe.includes("/bin/") &&
    (exe.includes("homebrew") || exe.includes("/rh/") || exe.includes("/node") ||
     exe.includes("python") || exe.includes("ruby"));
  if (isToolchain) return false;
  return exe.includes("/snap/") || exe.includes("/opt/") ||
    exe.includes("/.local/share/applications") || exe.includes("/usr/share/applications");
}

/* ---- 真实应用图标 ----
   三个系统的取法都在 icon-provider.cjs。列表从不等图标：有缓存的立刻贴上，没缓存的后台取，
   取到后通过 window.__prockillIconsReady 批量更新匹配行的图标。 */
const { createIconProvider } = require("./icon-provider.cjs");
const { createWinWorker, winWorker, parseProcs, createCpuTracker } = require("./win-worker.cjs");

const iconWorker = IS_WIN ? createWinWorker() : null;
const iconProvider = createIconProvider({
  fileIcon: file => window.utools?.getFileIcon?.(file),
  onReady: entries => {
    window.__prockillIconsReady?.(entries);
  },
  winIcons: async (files) => {
    const payload = Buffer.from(JSON.stringify(files), "utf8").toString("base64");
    return JSON.parse(await iconWorker.request("icons", payload, 20000));
  },
});

function simpleHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function attachUsageIcons(apps) {
  const rows = iconProvider.attach(apps.map(item => item.app));
  return apps.map((item, i) => ({ ...item, app: rows[i] }));
}

/* ---- 采集原始进程（异步，不阻塞事件循环）---- */
async function rawProcsUnix() {
  // mac comm= 可能是带空格的完整 .app 路径，不能和 args= 写在同一行用 \S+ 切开。
  // 分两次采：comm 作 exe/name，args 作 commandLine（搜端口 / 认 -jar）。
  if (IS_MAC) {
    const [commOut, argsOut] = await Promise.all([
      shAsync("ps", ["-axwwo", "pid=,ppid=,pcpu=,rss=,lstart=,comm="], 32 * 1024 * 1024),
      shAsync("ps", ["-axwwo", "pid=,args="], 32 * 1024 * 1024),
    ]);
    const argsByPid = new Map();
    for (const line of argsOut.split("\n")) {
      const am = line.match(/^\s*(\d+)\s+(.*)$/);
      if (am) argsByPid.set(+am[1], (am[2] || "").trim());
    }
    const list = [];
    for (const line of commOut.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.*)$/);
      if (!m) continue;
      const fields = macProcessFields((m[6] || "").trim(), argsByPid.get(+m[1]) || "");
      list.push({
        pid: +m[1], ppid: +m[2], cpu: parseFloat(m[3]) || 0,
        memMb: (+m[4]) / 1024, startedAt: m[5],
        exe: fields.exe, name: fields.name, commandLine: fields.commandLine,
      });
    }
    inheritBundleExecutables(list);
    return list;
  }
  // Linux：comm 在前（无空格短名），args 在后（含路径的完整命令行）
  const out = await shAsync("ps", ["-axwwo", "pid=,ppid=,pcpu=,rss=,lstart=,comm=,args="], 32 * 1024 * 1024);
  const list = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const name = m[6].trim();           // comm，稳定短名
    const commandLine = (m[7] || "").trim();
    const exe = linuxExecutableFromCommand(name, commandLine);
    list.push({
      pid: +m[1], ppid: +m[2], cpu: parseFloat(m[3]) || 0,
      memMb: (+m[4]) / 1024, startedAt: m[5], exe, name,
      commandLine,
    });
  }
  return list;
}
// Windows：进程表来自常驻的 PowerShell（见 win-worker.cjs），一次查询拿全路径、父子、内存和
// 累计 CPU 时间；占用率由相邻两次采样的累计时间之差算出，不再查又慢又容易超时的性能计数器表。
const winCpu = createCpuTracker(os.cpus().length);
let winWarmInFlight = null;
async function rawProcsWin() {
  if (winWarmInFlight) return winWarmInFlight;
  const { now, list } = parseProcs(await winWorker().request("procs"));
  return winCpu(now, list);
}
function warmProcsWin() {
  if (!IS_WIN || winWarmInFlight) return;
  winWarmInFlight = (async () => {
    const { now, list } = parseProcs(await winWorker().request("procs"));
    return winCpu(now, list);
  })();
  winWarmInFlight.catch(() => {}).finally(() => { winWarmInFlight = null; });
}
async function rawProcs() {
  try {
    return IS_WIN ? await rawProcsWin() : await rawProcsUnix();
  } catch (e) {
    console.error("[ProcKill] rawProcs failed", e);
    throw e;
  }
}

/* ---- 合并 ---- */
function merge(raw) {
  const groups = new Map();
  const byPid = new Map(raw.map((p) => [p.pid, p]));
  for (const p of raw) {
    const ab = appBundle(p.exe);
    // gui：分组键命中 app bundle 即视为界面进程候选（与后端 collect_raw 一致，
    // 系统目录下 .app 的最终排除交由 listByCategory 的 isGui 把关）；否则按 exe 路径判定。
    let key, identity, display, bundle, graphical;
    if (ab) {
      identity = "app:" + ab.bundle;
      key = identity;
      display = ab.name;
      bundle = ab.bundle;
      graphical = true;
    } else if (p.exe) {
      // 非 bundle 程序只归并同一 exe 的同一棵进程树，避免把两个独立的
      // node/python 实例或同目录的不同程序一起结束。
      const rootPid = findExecutableTreeRootPid(p, byPid);
      identity = "exe:" + p.exe;
      key = identity + "#" + rootPid;
      display = serviceDisplayName(p.name, p.commandLine);
      bundle = p.exe;
      graphical = isGraphicalApp(p.exe);
    } else {
      identity = "name:" + p.name;
      key = identity + "#" + p.pid;
      display = serviceDisplayName(p.name, p.commandLine);
      bundle = "";
      graphical = false;
    }
    // systemOwned 独立于后台分类：Finder 等图形系统应用不是后台进程，
    // 但真实图标缺失时仍应显示系统图标，而不是普通应用占位图标。
    const systemOwned = isSystemPath(p.exe, p.name);
    const sys = systemOwned && !graphical;
    if (!groups.has(key)) groups.set(key, { key, identity, display, bundle, members: [], sys, systemOwned });
    const group = groups.get(key);
    group.sys = group.sys || sys;
    group.systemOwned = group.systemOwned || systemOwned;
    group.members.push(p);
  }
  const rows = [];
  for (const g of groups.values()) {
    if (!g.members.length) continue;
    g.members.sort((a, b) => b.memMb - a.memMb);
    const main = g.members[0];
    const totalCpu = g.members.reduce((a, m) => a + m.cpu, 0);
    const totalMem = g.members.reduce((a, m) => a + m.memMb, 0);
    const allPids = g.members.map((m) => m.pid);
    const helpers = g.members.length > 1
      ? g.members.map((m, i) => ({
          name: m.name, role: inferRole(m.name, m.commandLine, i === 0),
          cpu: Math.round(m.cpu * 10) / 10, mem: m.memMb, pid: m.pid,
        }))
      : [];
    const snapshotToken = simpleHash(g.members
      .map((p) => `${p.pid}:${p.startedAt || "unknown"}`)
      .sort()
      .join(","));
    rows.push({
      id: "g" + simpleHash(g.key), identity: g.identity, name: g.display,
      snapshotToken,
      monogram: monogramFor(g.display),
      procs: g.members.length,
      cpu: Math.round(totalCpu * 10) / 10, mem: totalMem,
      pid: main.pid, path: g.bundle || main.exe,
      ...(IS_MAC && !g.bundle.startsWith("/") && main.startedAt
        ? { iconStart: Math.floor(Date.parse(main.startedAt) / 1000) } : {}),
      commandLine: redactCommandLine(main.commandLine || ""),
      helpers, sys: g.sys || undefined, systemOwned: g.systemOwned || undefined, allPids,
    });
  }
  return rows;
}

/* ---- 上一次的进程快照 ----
   打开插件时新数据要等采集（Windows 冷启动约一秒），这段时间先把上一次的列表画出来，
   新数据到了再替换。内存里一直留着最近一次；退出插件时写一份到临时目录，下次冷启动也能用。
   存的是筛选前的全部行，不含图标（图标另有缓存）。结束进程前会重新核对，旧行不会误杀。 */
const SNAPSHOT_FILE = path.join(os.tmpdir(), "goose-monitor-last-v1.json");
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PORTS_CACHE_MS = 1500;
let lastSnapshot = null;
/** @type {import("../packages/core/src/types").GuiSnapshot | null} */
let lastGuiSnapshot = null;
let lastPortsCache = null;
let collectInFlight = null;

function loadSnapshotFromDisk() {
  try {
    const stored = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8"));
    if (stored && Array.isArray(stored.rows) && Date.now() - stored.savedAt < SNAPSHOT_MAX_AGE_MS) return stored.rows;
  } catch (_) { /* 第一次运行或文件损坏 */ }
  return null;
}

function saveSnapshotToDisk() {
  if (!lastSnapshot) return;
  const rows = lastSnapshot.map(({ iconUrl, ...row }) => row);
  // 行里有命令行，只让当前用户可读（Linux 的 /tmp 是所有用户共用的）。
  fs.writeFile(SNAPSHOT_FILE, JSON.stringify({ savedAt: Date.now(), rows }), { mode: 0o600 }, () => {});
}

// 从全部行里取出某个分类要显示的行，并贴上已缓存的图标。
function rowsForCategory(all, category) {
  let rows = all;
  if (category === "bg") {
    rows = rows.filter((r) => r.sys);
  } else if (category === "gui" && lastGuiSnapshot && lastGuiSnapshot.status === "supported") {
    const pidSet = new Set(lastGuiSnapshot.pids);
    rows = rows.filter((r) => (r.allPids || [r.pid]).some((pid) => pidSet.has(pid)));
  }
  rows = [...rows].sort(category === "cpu" ? (a, b) => b.cpu - a.cpu : (a, b) => b.mem - a.mem);
  return iconProvider.attach(rows);
}

/** 同步返回上一次快照里该分类的行；没有快照返回 null。 */
function getCachedProcesses(category) {
  if (!lastSnapshot) lastSnapshot = loadSnapshotFromDisk();
  if (!lastSnapshot) return null;
  if (category === "gui" && (!lastGuiSnapshot || lastGuiSnapshot.status !== "supported")) return null;
  return rowsForCategory(lastSnapshot, category);
}

/** 同步返回上一次采集到的可见窗口快照；尚未采集过返回 null。 */
function getCachedGuiSnapshot() {
  return lastGuiSnapshot;
}

function collectPortsCached() {
  if (lastPortsCache && Date.now() - lastPortsCache.at < PORTS_CACHE_MS) {
    return Promise.resolve(lastPortsCache.map);
  }
  return collectListenPorts()
    .then((map) => {
      lastPortsCache = { at: Date.now(), map };
      return map;
    })
    .catch((error) => {
      console.error("[ProcKill] collectListenPorts failed", error);
      return lastPortsCache ? lastPortsCache.map : new Map();
    });
}

// 合并并发的全量采集请求，避免快速切分类时重复跑 WMI 与 netstat。
function collectAllRows() {
  if (!collectInFlight) {
    collectInFlight = Promise.all([rawProcs(), collectPortsCached()])
      .then(([raw, portsByPid]) => {
        const rows = merge(raw);
        attachListenPorts(rows, portsByPid);
        lastSnapshot = rows;
        return rows;
      })
      .finally(() => {
        collectInFlight = null;
      });
  }
  return collectInFlight;
}

async function listByCategory(category) {
  const rows = await collectAllRows();
  return rowsForCategory(rows, category);
}

// Windows 拉起常驻采集进程要一秒左右：preload 一加载就先采一次，界面来要数据时它已经就绪，
// 同时也给 CPU 占用率留下一个可比的起点。
warmProcsWin();

let guiCapabilityPromise = null;
let networkCapabilityPromise = null;
let gpuCapabilityPromise = null;

function capabilityError(error) {
  return String((error && error.message) || error || "未知错误");
}

/** @returns {Promise<import("../packages/core/src/types").Capability>} */
function getGuiCapability() {
  if (process.platform !== "darwin" && process.platform !== "win32") return Promise.resolve({ status: "unsupported" });
  if (!guiCapabilityPromise) {
    guiCapabilityPromise = getVisibleWindowPids().then((pids) => {
      lastGuiSnapshot = { status: "supported", sampledAt: Date.now(), pids };
      return { status: "supported" };
    }).catch((error) => ({ status: "unavailable", error: capabilityError(error) }));
  }
  return guiCapabilityPromise;
}

/** @returns {Promise<import("../packages/core/src/types").GuiSnapshot>} */
async function getGuiSnapshot() {
  try {
    const pids = await getVisibleWindowPids();
    /** @type {import("../packages/core/src/types").GuiSnapshot} */
    const snapshot = { status: "supported", sampledAt: Date.now(), pids };
    lastGuiSnapshot = snapshot;
    return snapshot;
  } catch (error) {
    return { status: "error", sampledAt: Date.now(), pids: [], error: capabilityError(error) };
  }
}

/** @returns {Promise<import("../packages/core/src/types").Capability>} */
function getNetworkCapability() {
  if (!IS_MAC) return Promise.resolve({ status: "unsupported" });
  if (!networkCapabilityPromise) {
    networkCapabilityPromise = probeNettop().then(() => ({ status: "supported" }))
      .catch((error) => ({ status: "unavailable", error: capabilityError(error) }));
  }
  return networkCapabilityPromise;
}

/** @returns {Promise<import("../packages/core/src/types").NetworkSnapshot>} */
async function getNetworkSnapshot() {
  const sampledAt = Date.now();
  try {
    const [before, portsByPid] = await Promise.all([
      rawProcs(),
      collectListenPorts().catch((error) => {
        console.error("[ProcKill] collectListenPorts failed", error);
        return new Map();
      }),
    ]);
    const rates = await collectNettop();
    const after = await rawProcs();
    const rows = merge(after);
    attachListenPorts(rows, portsByPid);
    const apps = aggregateNetworkUsage(rows, rates, before, after);
    return { status: "supported", sampledAt, windowMs: 1000, apps: attachUsageIcons(apps) };
  } catch (error) {
    return { status: "error", sampledAt, apps: [], error: capabilityError(error) };
  }
}

/** @returns {Promise<import("../packages/core/src/types").GpuCapability>} */
function getGpuCapability() {
  if (!IS_MAC) return Promise.resolve({ status: "unsupported", reason: "仅支持 macOS" });
  if (!gpuCapabilityPromise) {
    gpuCapabilityPromise = probeGpu();
  }
  return gpuCapabilityPromise;
}

/** @returns {Promise<import("../packages/core/src/types").GpuSnapshot>} */
async function getGpuSnapshot() {
  const sampledAt = Date.now();
  try {
    const rows = await collectAllRows();
    const snapshot = await collectGpuSnapshot(rows);
    if (snapshot.status === "supported" && snapshot.apps.length) {
      return { ...snapshot, apps: attachUsageIcons(snapshot.apps) };
    }
    return snapshot;
  } catch (error) {
    return { status: "error", sampledAt, apps: [], error: capabilityError(error) };
  }
}

function redactCommandLine(cmd) {
  if (!cmd || typeof cmd !== "string") return "";
  let out = cmd;
  // URL 里的 user:pass@（跳过不含 :// 的命令，并锚定 scheme 起点避免长 base64 参数二次方回溯）
  if (out.includes("://")) {
    out = out.replace(/(^|[\s"'=([,])([a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g, "$1$2***$4");
  }
  // Authorization: Bearer <token> / Basic <token>
  if (/authorization/i.test(out)) {
    out = out
      .replace(/(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)([^\s"']+)/gi, "$1***")
      .replace(/(authorization\s*[:=]\s*)([^\s"']+)/gi, "$1***");
  }
  // --password=xxx / --token=xxx / --secret=xxx / api_key=xxx / apikey=xxx / key=xxx
  if (out.includes("=")) {
    out = out.replace(/(^|[\s&;,?"'(=:{.])((?:--?)?(?:[a-z0-9_-]*?(?:password|passwd|pwd|token|secret|apikey|api_key|api-key|access_key|private_key)|key)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, "$1$2***");
  }
  // --password xxx / --token xxx / --secret xxx / --apikey xxx
  if (out.includes("--")) {
    out = out.replace(/(^|[\s"'=])(--[a-z0-9_-]*?(?:password|passwd|pwd|token|secret|apikey|api-key)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi, "$1$2***");
  }
  // -p<xxx>（如 mysql -psecret）
  if (out.includes("-p")) {
    out = out.replace(/(^|\s)(-p)([^\s"']+)/g, "$1$2***");
  }
  return out;
}

const CRITICAL_PROCESS_NAMES = new Set([
  // macOS
  "launchd", "kernel_task", "windowserver", "loginwindow", "finder", "dock",
  "systemuiserver", "mds", "mds_stores", "coreaudiod", "cfprefsd", "securityd",
  "opendirectoryd", "distnoted", "syslogd", "configd", "notifyd", "diskarbitrationd",
  // Windows
  "system", "smss.exe", "smss", "csrss.exe", "csrss", "wininit.exe", "wininit",
  "winlogon.exe", "winlogon", "services.exe", "services", "lsass.exe", "lsass",
  "svchost.exe", "svchost", "explorer.exe", "explorer", "dwm.exe", "dwm",
  // Linux
  "init", "systemd", "kthreadd", "xorg", "xwayland", "dbus-daemon",
  "systemd-udevd", "systemd-journald", "systemd-logind",
]);

function isCriticalProcessName(name) {
  if (!name || typeof name !== "string") return false;
  const base = name.trim().toLowerCase().replace(/^.*[\\/]/, "");
  return CRITICAL_PROCESS_NAMES.has(base);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAliveUnix(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

async function isPidAliveWin(pid) {
  try {
    const out = await shAsync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"]);
    return out.includes(`"${pid}"`);
  } catch {
    return false;
  }
}

async function waitPidsExit(pids, timeoutMs, checkAlive) {
  const deadline = Date.now() + timeoutMs;
  let alive = [...pids];
  while (alive.length && Date.now() < deadline) {
    await sleep(150);
    const next = [];
    for (const p of alive) {
      if (await checkAlive(p)) next.push(p);
    }
    alive = next;
  }
  return alive;
}

// 递归收集 pid 的所有后代（Unix；用本次 killProcess 已拿到的 raw 建父子表，不再 execSync）。
function descendantsUnix(rootPids, raw) {
  const childMap = new Map();
  for (const p of raw) {
    if (!childMap.has(p.ppid)) childMap.set(p.ppid, []);
    childMap.get(p.ppid).push(p.pid);
  }
  const result = new Set();
  const stack = [...rootPids];
  while (stack.length) {
    const p = stack.pop();
    if (result.has(p)) continue;
    result.add(p);
    for (const c of childMap.get(p) || []) if (!result.has(c)) stack.push(c);
  }
  return [...result];
}

async function killProcess(id, snapshotToken, pids, options) {
  if (typeof id !== "string" || !id || typeof snapshotToken !== "string" || !snapshotToken || !Array.isArray(pids)) {
    return { ok: false, killed: [], error: "无效的进程参数" };
  }
  const expected = new Set(pids.filter((p) => Number.isInteger(p) && p > 1));
  if (!expected.size) {
    return { ok: false, killed: [], error: "无效的 PID 列表" };
  }

  const SELF = process.pid;
  const raw = await rawProcs();
  const current = merge(raw).find((row) => row.id === id && row.snapshotToken === snapshotToken);

  // 保护 uTools/Codex 宿主链：结束任一祖先都可能连带关闭当前插件。
  const byPid = new Map(raw.map((p) => [p.pid, p]));
  const protectedPids = new Set([SELF, 0, 1]);
  let ancestor = byPid.get(SELF)?.ppid;
  while (ancestor && !protectedPids.has(ancestor)) {
    protectedPids.add(ancestor);
    ancestor = byPid.get(ancestor)?.ppid;
  }

  const allowSystem = Boolean(options && options.allowSystem === true);
  // 第 1 级关键进程无论如何拒绝；第 2 级系统进程仅在调用方明确允许时放行。
  if (current) {
    const hasCriticalMember =
      current.pid <= 1 ||
      isCriticalProcessName(current.name) ||
      current.allPids.some((p) => {
        if (p <= 1) return true;
        const proc = byPid.get(p);
        return !!(proc && (isCriticalProcessName(proc.name) || isCriticalProcessName(proc.exe)));
      });
    if (hasCriticalMember) {
      return { ok: false, killed: [], error: "受保护的系统关键进程，禁止结束" };
    }
    const isSystemGroup = Boolean(current.sys) || Boolean(current.systemOwned);
    if (isSystemGroup && !allowSystem) {
      return { ok: false, killed: [], error: "系统进程需用组合键结束" };
    }
  }

  // 只接受仍属于同一分组、且用户确认时就存在的 PID。PID 已复用到别组会被拒绝。
  let targets = current
    ? current.allPids.filter((p) => expected.has(p) && !protectedPids.has(p))
    : [];
  if (!targets.length) {
    return { ok: false, killed: [], error: "目标已变化、已退出或属于受保护进程，请刷新后重试" };
  }

  const killed = [];
  const errors = [];
  const GRACE_MS = 3000;

  if (IS_WIN) {
    // taskkill /T 会递归处理子进程，因此只提交组内没有目标祖先的根，避免重复终止被误报失败。
    const targetSet = new Set(targets);
    const roots = targets.filter((pid) => {
      let parent = byPid.get(pid)?.ppid;
      const seen = new Set();
      while (parent && !seen.has(parent)) {
        if (targetSet.has(parent)) return false;
        seen.add(parent);
        parent = byPid.get(parent)?.ppid;
      }
      return true;
    });
    const gracefulPids = [];
    for (const p of roots) {
      if (!Number.isInteger(p) || p <= 1) continue;
      try {
        // 先尝试不带 /F 的优雅关闭
        await execFileAsync("taskkill", ["/T", "/PID", String(p)], { windowsHide: true });
        gracefulPids.push(p);
      } catch {
        gracefulPids.push(p);
      }
    }
    const stillAlive = await waitPidsExit(gracefulPids, GRACE_MS, isPidAliveWin);
    for (const p of gracefulPids) {
      if (!stillAlive.includes(p)) killed.push(p);
    }
    for (const p of stillAlive) {
      try {
        await execFileAsync("taskkill", ["/T", "/F", "/PID", String(p)], { windowsHide: true });
        killed.push(p);
      } catch (e) {
        if (!(await isPidAliveWin(p))) killed.push(p);
        else errors.push(`PID ${p}: ${String((e && e.message) || e)}`);
      }
    }
  } else {
    // 先递归展开整棵树，过滤掉受保护 PID 与关键进程，先发 SIGTERM，等待 3 秒仍在再升级 SIGKILL。
    const all = descendantsUnix(targets, raw).filter((p) => {
      if (p === SELF || p <= 1 || protectedPids.has(p)) return false;
      const proc = byPid.get(p);
      if (proc && (isCriticalProcessName(proc.name) || isCriticalProcessName(proc.exe))) return false;
      return true;
    });
    // 先杀子后杀父，减少重新派生
    all.sort((a, b) => b - a);
    const pending = [];
    for (const p of all) {
      try {
        process.kill(p, "SIGTERM");
        pending.push(p);
      } catch (e) {
        // ESRCH（已退出）也算目标不在
        if (e && e.code === "ESRCH") killed.push(p);
        else errors.push(`PID ${p}: ${String((e && e.message) || e)}`);
      }
    }
    const stillAlive = await waitPidsExit(pending, GRACE_MS, (p) => Promise.resolve(isPidAliveUnix(p)));
    for (const p of pending) {
      if (!stillAlive.includes(p)) killed.push(p);
    }
    for (const p of stillAlive) {
      try {
        process.kill(p, "SIGKILL");
        killed.push(p);
      } catch (e) {
        if (e && e.code === "ESRCH") killed.push(p);
        else errors.push(`PID ${p}: ${String((e && e.message) || e)}`);
      }
    }
  }

  if (errors.length) return { ok: false, killed, error: errors.join("；") };
  if (!killed.length) return { ok: false, killed, error: "没有进程被结束（目标可能已变化）" };
  return { ok: true, killed };
}

window.gooseMonitor = {
  invalidateIcon: (key, url) => iconProvider.invalidate(key, url),
  getRuntimePlatform: () => IS_MAC ? "mac" : IS_WIN ? "win" : "linux",
  getOsVersion: () => String(os.release()).split(".")[0],
  getArch: () => process.arch,
  getGuiCapability,
  getGuiSnapshot,
  getCachedGuiSnapshot,
  getNetworkCapability,
  getNetworkSnapshot,
  getGpuCapability,
  getGpuSnapshot,
  listProcesses: (category) => Promise.resolve(listByCategory(category)),
  getCachedProcesses,
  killProcess: (id, snapshotToken, pids, options) => killProcess(id, snapshotToken, pids, options),
};

/* ============================================================
   uTools 接入层（仅在 uTools 环境生效，开发态/普通浏览器自动跳过）
   - 监听插件进入：把主输入框带进来的关键词交给前端过滤
   - 接管 uTools 子输入框：用户在 uTools 顶部输入框打字 → 实时过滤前端列表
   前端契约（main.ts 实现，挂在 window 上）：
     · window.__prockillEnter(keyword: string)   —— 进入时调用一次，keyword 为初始搜索词（无词时传 ""）
     · window.__prockillSubInput(text: string)    —— uTools 子输入框每次变化时调用并实时过滤
   注意：preload 与插件页面共享同一个 window，故可直接读写 window.__prockill*。
   ⚠️ 键盘事件（回车 / 上下）只由前端 main.ts 接管一次，preload 不得再注册 keydown，
      否则同一事件被处理两遍（按一次 ↓ 跳两行）。
   ============================================================ */
(function setupUtoolsBridge() {
  // 非 uTools 环境（开发态）utools 不存在，直接返回，不报错
  if (typeof utools === "undefined" || !utools) return;

  // main = 吸附在搜索框下的小窗；detach / browser = 独立窗口。
  // 类名只在吸附时加上，样式据此把浅色背景改成 #f4f4f4；独立窗口保持原主题色。
  var attachedChrome = false;
  function readAttachedWindow() {
    try {
      if (typeof utools.getWindowType !== "function") return true;
      return utools.getWindowType() === "main";
    } catch (e) {
      return true;
    }
  }
  function paintAttachedChrome() {
    var root = document.documentElement;
    if (!root || !root.classList) return;
    root.classList.toggle("utools-attached", attachedChrome);
  }
  function syncAttachedChrome(attached) {
    attachedChrome = attached;
    paintAttachedChrome();
  }
  syncAttachedChrome(readAttachedWindow());
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", paintAttachedChrome, { once: true });
  }

  // 回车 / 上下键统一由前端 main.ts 的 window 捕获监听处理（它已在捕获阶段处理
  // 宿主转发进来的 Return/Up/Down，并区分搜索框、交互控件与列表页）。
  // preload 与页面共享同一个 window，这里若再接管一次，同一事件会被处理两遍：
  // 按一次 ↓ 就跳两行、回车会连发两次结束。故此处不注册任何按键监听。
  // 把初始关键词交给前端过滤。前端钩子可能晚于 preload 注册，
  // 故做一次轮询重试，命中即停（最多约 3 秒），避免进入瞬间钩子尚未挂载而丢词。
  // 用单一 timer + pending 关键词：多次快速进入只保留最后一次，避免并存的多个 timer
  // 让旧关键词在新关键词之后触发、反写出错误状态。
  var enterTimer = null;
  var pendingKeyword = "";
  var pendingEntryCode = "prockill";
  function resolveEntryCode(entry) {
    if (entry && entry.code === "prockill-search") return "prockill-search";
    if (entry && (entry.type === "regex" || entry.type === "over")) return "prockill-search";
    return "prockill";
  }
  function pushEnterKeyword(keyword, entryCode) {
    pendingKeyword = keyword;
    pendingEntryCode = entryCode || "prockill";
    // 钩子已就绪（多数情况：插件已打开后再次带词进入）→ 立即同步调用，无 100ms 延迟
    if (typeof window.__prockillEnter === "function") {
      if (enterTimer !== null) { clearInterval(enterTimer); enterTimer = null; }
      try { window.__prockillEnter(pendingKeyword, pendingEntryCode); } catch (e) { console.error("[ProcKill] __prockillEnter 调用失败", e); }
      return;
    }
    if (enterTimer !== null) return; // 已有 timer 在跑，它会消费最新的 pendingKeyword
    let tries = 0;
    enterTimer = setInterval(() => {
      tries += 1;
      if (typeof window.__prockillEnter === "function") {
        try { window.__prockillEnter(pendingKeyword, pendingEntryCode); } catch (e) { console.error("[ProcKill] __prockillEnter 调用失败", e); }
        clearInterval(enterTimer); enterTimer = null;
      } else if (tries >= 30) {
        clearInterval(enterTimer); enterTimer = null;
      }
    }, 100);
  }

  // 接管 uTools 顶部子输入框为我们的搜索框：顶部输入 → 实时过滤前端列表。
  // 关键：setSubInput 必须在 onPluginEnter 回调内调用、且每次进入都重新设置——
  // uTools 的机制是"进入插件后主输入框才变子输入框"，在 IIFE 顶层提前注册不可靠，
  // 会导致子输入框不显示（参考 goose-note preload.cjs 的实现）。第三参 true=聚焦。
  function installSubInput() {
    if (typeof utools.setSubInput !== "function") return;
    try {
      utools.setSubInput(({ text }) => {
        if (typeof utools.dbStorage?.setItem === "function") {
          utools.dbStorage.setItem(QUERY_PREF_KEY, String(text || "").slice(0, 200));
        }
        if (typeof window.__prockillSubInput === "function") {
          try { window.__prockillSubInput(text || ""); } catch (e) { console.error("[ProcKill] __prockillSubInput 调用失败", e); }
        }
      }, "过滤应用或进程…", true);
      // 官方 API 只有 onChange；若宿主另有回车回调则转给前端，不抢输入焦点。
      if (typeof utools.onSubInputEnter === "function") {
        try {
          utools.onSubInputEnter(() => {
            window.__prockillHostKey?.("Enter");
          });
        } catch (e) { /* 宿主未实现则忽略 */ }
      }
    } catch (e) {
      console.error("[ProcKill] setSubInput 失败", e);
    }
  }

  // 监听插件进入：text 表示无搜索词；regex/over 会带入搜索词。
  // 关闭超过 5 分钟再进入时清空历史筛选，subInput 与列表都显示全部。
  if (typeof utools.onPluginEnter === "function") {
    utools.onPluginEnter((entry) => {
      window.__prockillHostInactive = false;
      // 常驻采集进程闲置会退出，进入时先拉起来，不等界面第一次请求。
      warmProcsWin();
      syncAttachedChrome(readAttachedWindow());
      // 必须在 setSubInput 前读取；部分宿主会在安装回调时先发送空文本。
      let savedQuery = "";
      if (typeof utools.dbStorage?.getItem === "function") {
        const rawQuery = utools.dbStorage.getItem(QUERY_PREF_KEY);
        const leftAt = utools.dbStorage.getItem(QUERY_LEFT_AT_PREF_KEY);
        savedQuery = resolvePersistedQuery(rawQuery, leftAt);
        // 过期则写回空串，避免前端 init / 下次进入仍读到旧词。
        if (savedQuery !== String(rawQuery || "").slice(0, 200)) {
          try { utools.dbStorage.setItem(QUERY_PREF_KEY, ""); } catch (e) { /* 忽略 */ }
        }
      }
      // 每次进入都重新接管子输入框（uTools 退出/再进会清掉上次的 subInput）
      installSubInput();
      const keyword = resolveEntryQuery(entry, savedQuery);
      pushEnterKeyword(keyword, resolveEntryCode(entry));
      // 进入时把显式关键词或历史筛选同步回宿主输入框。
      if (typeof utools.setSubInputValue === "function") {
        try { utools.setSubInputValue(keyword); } catch (e) { /* 子输入框可能尚未就绪，忽略 */ }
      }
    });
  } else {
    // 极少数无 onPluginEnter 的环境，退化为顶层注册一次
    installSubInput();
  }

  // 分离成独立窗口后立刻去掉吸附底色，不等页面重载。
  if (typeof utools.onPluginDetach === "function") {
    utools.onPluginDetach(() => syncAttachedChrome(false));
  }

  // 插件退出：记离开时间 + 移除子输入框接管，避免残留到其它插件/主界面
  if (typeof utools.onPluginOut === "function") {
    utools.onPluginOut(() => {
      window.__prockillHostInactive = true;
      saveSnapshotToDisk();
      if (enterTimer !== null) {
        clearInterval(enterTimer);
        enterTimer = null;
        pendingKeyword = "";
      }
      if (typeof window.__prockillOut === "function") {
        try { window.__prockillOut(); } catch (e) { console.error("[ProcKill] __prockillOut 调用失败", e); }
      }
      if (typeof utools.dbStorage?.setItem === "function") {
        try { utools.dbStorage.setItem(QUERY_LEFT_AT_PREF_KEY, String(Date.now())); } catch (e) { /* 忽略 */ }
      }
      if (typeof utools.removeSubInput === "function") {
        try { utools.removeSubInput(); } catch (e) { /* 忽略 */ }
      }
    });
  }

})();
