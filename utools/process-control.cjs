// Only act on members of the selected snapshot. Never expand a PID into a tree.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Additional guard for host helpers and security software, independent of system overrides.
const protectedName = /security|antivirus|anti[-_ ]?malware|defender|endpoint|firewall|xprotect|crowdstrike|falcon|sentinel|sophos|kaspersky|\beset|malwarebytes|msmpeng|windefend|auditd|fapolicyd|clamav|clamd|keychain|keyring|credential|authenticat|vpn|utools|ztools/i;
const hints = {
  win32: "请检查 Windows 服务恢复设置和任务计划程序",
  darwin: "请检查 launchd 保活和登录项",
  linux: "请检查 systemd 用户服务及其触发器",
};

function sameProcess(a, b) {
  return b && a.pid === b.pid && a.startedAt === b.startedAt && a.exe === b.exe && a.name === b.name && a.uid === b.uid;
}

function checkHost(byPid, targets, self, critical) {
  if (!byPid.has(self)) throw Error("无法核实宿主进程");
  const ancestors = new Set([0, 1]);
  for (let pid = self; pid && !ancestors.has(pid); pid = byPid.get(pid)?.ppid) ancestors.add(pid);
  for (const p of targets) {
    if (p.pid === self) throw Error(`PID ${p.pid} 是插件宿主进程`);
    if (ancestors.has(p.pid)) throw Error(`PID ${p.pid} 是插件宿主的祖先进程`);
    if (critical(p.exe) || critical(p.name)) throw Error(`PID ${p.pid} 是系统关键进程`);
    const match = protectedName.exec(p.name + " " + p.exe);
    if (match) throw Error(`PID ${p.pid} 的名称或路径命中保护规则「${match[0]}」`);
    if (!p.startedAt) throw Error(`PID ${p.pid} 缺少启动时间`);
  }
}

function closeBlockReason(byPid, targets, critical, self = process.pid, uid = process.getuid?.()) {
  try {
    checkHost(byPid, targets, self, critical);
    if (uid !== undefined && (!uid || targets.some(p => p.uid !== uid))) return "非当前普通用户进程";
  } catch (err) {
    return err.message;
  }
}

function assertExclusive(p, selected, raw) {
  if (raw.some(child => child.ppid === p.pid && !selected.has(child.pid))) {
    throw Error("托管进程包含其他应用");
  }
}

async function macJobs(run) {
  const out = await run("/bin/launchctl", ["list"]);
  if (!/^PID\s+Status\s+Label/m.test(out)) throw Error("无法核实 launchd 列表");
  const jobs = new Map();
  for (const line of out.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+\S+\s+(.+)$/);
    if (!match) continue;
    if (jobs.has(+match[1])) throw Error("多个 launchd 项共用同一 PID");
    jobs.set(+match[1], match[2].trim());
  }
  return jobs;
}

async function macJob(p, label, { run, uid, home, files }) {
  // GUI application records are transient registrations, not user LaunchAgents.
  if (!label || (label.startsWith("application.") && p.exe.includes(".app/"))) return null;
  if (!/^[\w.-]+$/.test(label) || protectedName.test(label)) {
    throw Error("受保护或无法确认的 launchd 项");
  }
  // System jobs are never booted out. Signal the selected process and only report a relaunch.
  if (/^com\.apple\./i.test(label)) return { key: label };
  const job = `gui/${uid}/${label}`;
  const info = await run("/bin/launchctl", ["print", job]);
  const field = key => info.match(new RegExp("^\\t" + key + " = (.+)$", "m"))?.[1].trim();
  const plist = field("path");
  if (/^\t(?:endpoints|sockets|event triggers) = \{/m.test(info) || +field("pid") !== p.pid || field("program") !== p.exe || !p.exe.startsWith("/") ||
      !plist || path.dirname(plist) !== path.join(home, "Library/LaunchAgents") ||
      !plist.endsWith(".plist") || protectedName.test(plist) || files.lstatSync(plist).uid !== uid ||
      !files.lstatSync(plist).isFile()) throw Error("无法确认个人 LaunchAgent 的归属");
  // Boot out this session's job, leaving the plist and enabled state intact.
  return { key: job, stop: () => run("/bin/launchctl", ["bootout", job]) };
}

async function linuxJob(p, { run, uid, home, files }) {
  const proc = "/proc/" + p.pid;
  const groups = files.readFileSync(proc + "/cgroup", "utf8");
  const group = groups.match(/^(?:0:|\d+:name=systemd):(.+)$/m)?.[1];
  if (!group) throw Error("无法确认 cgroup 归属");
  if (!/\.service(?:\/|$)/.test(group.replace(`/user@${uid}.service/`, "/"))) return null;
  const unit = path.basename(group);
  if (!group.startsWith(`/user.slice/user-${uid}.slice/user@${uid}.service/`) ||
      !/^[\w][\w@.-]*\.service$/.test(unit) || protectedName.test(unit) ||
      files.statSync(proc).uid !== uid || files.readlinkSync(proc + "/exe") !== p.exe) {
    throw Error("非独占个人 systemd 服务或路径不符");
  }
  const systemctl = (...args) => run("/usr/bin/systemctl", ["--user", "--no-ask-password", ...args, unit]);
  const info = await systemctl("show", "--property=MainPID,ControlGroup,FragmentPath,RequiredBy,BoundBy,ConsistsOf,PropagatesStopTo,TriggeredBy,ActiveState");
  const fields = Object.fromEntries(info.split("\n").map(line => line.split(/=(.*)/s)));
  const fragment = fields.FragmentPath;
  const directory = "/sys/fs/cgroup" + group;
  const members = files.readFileSync(directory + "/cgroup.procs", "utf8").trim().split(/\s+/);
  if (files.readdirSync(directory, { withFileTypes: true }).some(entry => entry.isDirectory())) {
    throw Error("systemd 服务包含子控制组");
  }
  if (+fields.MainPID !== p.pid || fields.ControlGroup !== group || fields.ActiveState !== "active" ||
      !fragment || path.dirname(fragment) !== path.join(home, ".config/systemd/user") ||
      path.basename(fragment) !== unit || !files.lstatSync(fragment).isFile() || files.lstatSync(fragment).uid !== uid ||
      members.length !== 1 || +members[0] !== p.pid || fields.RequiredBy || fields.BoundBy ||
      fields.ConsistsOf || fields.PropagatesStopTo || fields.TriggeredBy) {
    throw Error("systemd 服务存在共享成员、依赖、触发器或归属不符");
  }
  // Explicit stop suppresses Restart= without changing enablement.
  return { key: unit, stop: () => systemctl("stop", "--no-block") };
}

function createProcessControl({
  read, merge, critical, run, worker, platform = process.platform, self = process.pid,
  uid = process.getuid?.(), home = os.homedir(), files = fs,
  signal = (pid, kind) => process.kill(pid, kind),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const env = { run, uid, home, files };
  return async function killProcess(id, token, pids) {
    const killed = new Set();
    const errors = new Set();
    const managed = new Map();
    const systemJobs = new Map();
    const restarts = [];
    const blocked = new Set();
    const fail = (pid, reason) => {
      blocked.add(pid);
      errors.add(`PID ${pid}：${reason}`);
    };
    try {
      if (!Array.isArray(pids) || !pids.length || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 1) ||
          !id || !token || new Set(pids).size !== pids.length) throw Error("无效的进程快照");
      const selected = new Set(pids);
      const initial = await read(true);
      const row = merge(initial).find(r => r.id === id && r.snapshotToken === token);
      const allowed = row?.closePids ?? row?.allPids;
      if (!allowed || allowed.length !== selected.size || allowed.some(pid => !selected.has(pid))) {
        throw Error("目标已变化或已退出，请刷新后重试");
      }
      if (row.closeBlocked) throw Error(row.closeBlocked);
      const original = new Map(initial.map(p => [p.pid, p]));
      const targets = pids.map(pid => original.get(pid));
      checkHost(original, targets, self, critical);

      // A sibling already present before signalling is not a replacement.
      const before = new Set(original.keys());
      const seen = new Map();
      const exitSample = new Map();
      let sampleIndex = 0;
      const reused = new Set();
      const parents = new Map(targets.map(t => [t.ppid, original.get(t.ppid)]));
      let acted = false;
      async function sample() {
        sampleIndex++;
        const raw = await read(true);
        const byPid = new Map(raw.map(p => [p.pid, p]));
        checkHost(byPid, targets, self, critical);
        for (const [pid, parent] of parents) {
          if (!parent || !sameProcess(parent, byPid.get(pid))) parents.delete(pid);
        }
        for (const p of raw) {
          if (!acted) before.add(p.pid);
          if (before.has(p.pid)) continue;
          const prior = seen.get(p.pid);
          if (prior && (!sameProcess(prior.process, p) || prior.process.ppid !== p.ppid)) reused.add(p.pid);
          if (!prior) seen.set(p.pid, { process: p, first: sampleIndex });
        }
        for (const p of targets) {
          const live = byPid.get(p.pid);
          if (live && !sameProcess(p, live)) fail(p.pid, "进程身份变化，可能已复用");
          if (!live) {
            if (platform !== "win32") {
              try {
                signal(p.pid, 0);
                fail(p.pid, "采样缺失但 PID 仍存在");
                continue;
              } catch (err) {
                if (err.code !== "ESRCH") {
                  fail(p.pid, "无法核实退出：" + err.message);
                  continue;
                }
              }
            }
            if (!killed.has(p.pid)) exitSample.set(p.pid, sampleIndex);
            killed.add(p.pid);
          } else if (killed.has(p.pid)) fail(p.pid, "退出后再次出现");
        }
        return raw;
      }
      const pending = () => targets.filter(p => !killed.has(p.pid) && !blocked.has(p.pid) && !managed.has(p.pid));

      async function act(force) {
        const batch = pending();
        if (!batch.length) return;
        if (platform === "win32") {
          const request = { force, systemOwned: !!(row.systemOwned || row.sys), protectedPattern: protectedName.source,
            targets: batch.map(({ pid, startedAt, exe }) => ({ pid, startedAt, exe })) };
          const data = Buffer.from(JSON.stringify(request)).toString("base64");
          const results = JSON.parse(await worker().request("closeSelected", data));
          for (const p of batch) {
            const result = results.find(item => item.pid === p.pid);
            if (result?.error || typeof result?.managed !== "boolean") fail(p.pid, result?.error || "Windows 未确认操作");
            else if (result.managed) managed.set(p.pid, null);
          }
          return;
        }
        const jobs = platform === "darwin" ? await macJobs(run) : null;
        const actions = await Promise.all(batch.map(async p => {
          try {
            if (!uid || p.uid !== uid) throw Error("非当前普通用户进程");
            const job = jobs ? await macJob(p, jobs.get(p.pid), env) : await linuxJob(p, env);
            return { p, job };
          } catch (err) {
            fail(p.pid, err.message);
            return null;
          }
        }));
        const raw = await sample();
        acted = true;
        await Promise.all(actions.map(async action => {
          if (!action) return;
          const { p, job } = action;
          if (blocked.has(p.pid) || killed.has(p.pid)) return;
          try {
            if (job?.stop) {
              if (force) throw Error("托管归属变化");
              assertExclusive(p, selected, raw);
              managed.set(p.pid, job.key);
              await job.stop();
            } else {
              if (job) systemJobs.set(p.pid, job.key);
              signal(p.pid, force ? "SIGKILL" : "SIGTERM");
            }
          } catch (err) {
            if (job?.stop || err.code !== "ESRCH") fail(p.pid, err.message);
          }
        }));
      }

      await act(false);
      for (const delay of [150, 350, 750, 1750]) {
        await wait(delay);
        await sample();
        if (targets.every(p => killed.has(p.pid) || blocked.has(p.pid))) break;
      }
      // One escalation for surviving original identities only. Never signal a
      // managed process directly, or use a new PID as a retry target.
      if (pending().length) await act(true);
      await wait(250);
      await sample();
      await wait(1000);
      const final = await sample();
      const live = new Map(final.map(p => [p.pid, p]));
      let rows;
      for (const p of final) {
        if (before.has(p.pid) || reused.has(p.pid) || !p.startedAt || !p.exe || !uid || p.uid !== uid) continue;
        for (const t of targets) {
          if (!killed.has(t.pid) || blocked.has(t.pid) || t.uid !== p.uid || t.exe !== p.exe || t.name !== p.name) continue;
          if (seen.get(p.pid).first < exitSample.get(t.pid)) continue;
          const service = managed.get(t.pid) ?? systemJobs.get(t.pid);
          if (service) {
            // Recheck ownership without executing the returned stop action.
            try {
              const job = platform === "darwin"
                ? await macJob(p, (await macJobs(run)).get(p.pid), env)
                : await linuxJob(p, env);
              if (job?.key !== service) continue;
              restarts.push({ pid: p.pid, service });
              break;
            } catch { continue; }
          }
          const parent = parents.get(t.ppid);
          if (p.ppid !== t.ppid || p.ppid <= 1 || selected.has(p.ppid) ||
              !parent?.startedAt || !parent.exe || parent.uid !== uid) continue;
          rows ??= merge(final);
          const source = rows.find(r => (r.closePids ?? r.allPids).includes(p.ppid));
          if (!source || source.allPids.includes(p.pid)) continue;
          const sourceTargets = source.closePids ?? source.allPids;
          const { id, snapshotToken, name } = source;
          let locatable = false;
          try {
            checkHost(live, sourceTargets.map(pid => live.get(pid)), self, critical);
            locatable = sourceTargets.every(pid => live.get(pid)?.uid === uid);
          } catch { /* Protected parents are informational only. */ }
          restarts.push({ pid: p.pid, parent: { pid: p.ppid, name, ...(locatable ? { id, snapshotToken } : {}) } });
          break;
        }
      }
      for (const p of targets) {
        if (!killed.has(p.pid) && !blocked.has(p.pid)) fail(p.pid, managed.has(p.pid) ? "托管项停止后仍在运行" : "重试后仍在运行");
      }
    } catch (err) {
      errors.add("无法确认关闭：" + err.message);
    }
    if (errors.size && managed.size && hints[platform]) errors.add(hints[platform]);
    if (errors.size) return { ok: false, killed: [...killed], error: [...errors].join("；") };
    return { ok: true, killed: [...killed], ...(restarts.length ? { restarts } : {}) };
  };
}

module.exports = { createProcessControl, closeBlockReason };
