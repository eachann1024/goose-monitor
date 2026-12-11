const { execFile } = require("node:child_process");

const IOREG_PATH = "/usr/sbin/ioreg";
const IOREG_ARGS = ["-r", "-c", "IOAccelerator", "-l", "-w", "0"];
const IOREG_OPTS = { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 4000 };
const COLD_SAMPLE_DELAY_MS = 200;

/** @type {{ tsNs: bigint; byPid: Map<number, bigint> } | null} */
let lastSample = null;

/**
 * 解析 `ioreg -r -c IOAccelerator -l -w 0` 输出，提取每个 PID 的累计 GPU 时间（纳秒）。
 * @param {string} text
 * @returns {Map<number, bigint>}
 */
function parseIoAccelerator(text) {
  /** @type {Map<number, bigint>} */
  const byPid = new Map();
  const blocks = String(text || "").split(/^(?:\s*\|\s*)*\+-o\s+/m);
  for (const block of blocks) {
    if (!block) continue;
    const creatorMatch = block.match(/"IOUserClientCreator"\s*=\s*"pid\s+(\d+),/);
    if (!creatorMatch) continue;
    const pid = Number(creatorMatch[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;

    let totalNs = byPid.get(pid) ?? 0n;
    const appUsageMatch = block.match(/"AppUsage"\s*=\s*\(([^)]*)\)/);
    if (appUsageMatch) {
      const re = /"accumulatedGPUTime"\s*=\s*(\d+)/g;
      let m;
      while ((m = re.exec(appUsageMatch[1])) !== null) {
        try {
          totalNs += BigInt(m[1]);
        } catch {
          // 忽略异常数值
        }
      }
    }
    byPid.set(pid, totalNs);
  }
  return byPid;
}

/**
 * @param {typeof execFile} [execFileImpl]
 * @returns {Promise<string>}
 */
function runIoreg(execFileImpl = execFile) {
  return new Promise((resolve, reject) => {
    execFileImpl(IOREG_PATH, IOREG_ARGS, IOREG_OPTS, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout || ""));
    });
  });
}

/**
 * 探测当前平台是否支持免 sudo GPU 进程级采集。
 * @param {typeof execFile} [execFileImpl]
 * @returns {Promise<{ status: "supported" | "unsupported"; reason?: string }>}
 */
async function probeGpu(execFileImpl = execFile) {
  if (process.platform !== "darwin") {
    return { status: "unsupported", reason: "仅支持 macOS" };
  }
  try {
    const out = await runIoreg(execFileImpl);
    if (out.includes("IOUserClientCreator") || out.includes("AppUsage")) {
      return { status: "supported" };
    }
    return { status: "unsupported", reason: "未检测到 IOAccelerator GPU 节点" };
  } catch (error) {
    return { status: "unsupported", reason: String((error && error.message) || error) };
  }
}

/**
 * 采集一次 GPU 进程快照，并按应用组（app.allPids）聚合。
 * @param {Array<{ pid: number; allPids?: number[] }>} apps
 * @param {typeof execFile} [execFileImpl]
 * @returns {Promise<{ status: "supported" | "error"; sampledAt: number; windowMs?: number; apps: Array<{ app: any; activePids: number[]; gpuPct: number; gpuTimeSec: number }>; error?: string }>}
 */
async function collectGpuSnapshot(apps, execFileImpl = execFile) {
  if (process.platform !== "darwin") {
    return { status: "error", sampledAt: Date.now(), apps: [], error: "仅支持 macOS" };
  }
  try {
    if (!lastSample) {
      const firstOut = await runIoreg(execFileImpl);
      lastSample = { tsNs: process.hrtime.bigint(), byPid: parseIoAccelerator(firstOut) };
      await new Promise((resolve) => setTimeout(resolve, COLD_SAMPLE_DELAY_MS));
    }

    const prev = lastSample;
    const out = await runIoreg(execFileImpl);
    const nowNs = process.hrtime.bigint();
    const byPid = parseIoAccelerator(out);
    lastSample = { tsNs: nowNs, byPid };

    const elapsedNs = nowNs - prev.tsNs;
    const windowMs = elapsedNs > 0n ? Math.max(1, Math.round(Number(elapsedNs) / 1e6)) : 0;

    /** @type {Array<{ app: any; activePids: number[]; gpuPct: number; gpuTimeSec: number }>} */
    const result = [];
    for (const app of apps || []) {
      const pids = Array.isArray(app.allPids) && app.allPids.length ? app.allPids : [app.pid];
      const activePids = pids.filter((pid) => byPid.has(pid));
      if (!activePids.length) continue;

      let gpuPct = 0;
      let totalTimeNs = 0n;
      for (const pid of activePids) {
        const curNs = byPid.get(pid) ?? 0n;
        totalTimeNs += curNs;
        const prevNs = prev.byPid.get(pid);
        if (prevNs !== undefined && elapsedNs > 0n && curNs >= prevNs) {
          const deltaNs = curNs - prevNs;
          gpuPct += Math.max(0, (Number(deltaNs) / Number(elapsedNs)) * 100);
        }
      }

      result.push({
        app,
        activePids,
        gpuPct,
        gpuTimeSec: Number(totalTimeNs) / 1e9,
      });
    }

    result.sort((a, b) => (b.gpuPct - a.gpuPct) || (b.gpuTimeSec - a.gpuTimeSec));
    return {
      status: "supported",
      sampledAt: Date.now(),
      windowMs,
      apps: result,
    };
  } catch (error) {
    return {
      status: "error",
      sampledAt: Date.now(),
      apps: [],
      error: String((error && error.message) || error),
    };
  }
}

module.exports = { parseIoAccelerator, probeGpu, collectGpuSnapshot };
