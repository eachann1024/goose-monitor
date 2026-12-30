/* 给进程行配上真实的软件图标，三个系统各有取法：
   - macOS：问系统要应用包的图标（和访达里显示的一样），画成 64×64 PNG。
   - Windows：exe 自带的图标（交给常驻 PowerShell 取）；商店应用读安装目录里的 Logo 图片。
   - Linux：按 .desktop 文件找到图标名，再到图标主题目录里找对应的 PNG / SVG。
   取图标比列进程慢得多，所以列表从不等它：attach 只把已经缓存的图标贴上，没缓存的排进
   后台队列，取到后通知界面重画。结果同时存一份到用户缓存目录，下次打开插件直接就有。 */
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CACHE_LIMIT = 400;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 应用更新可能换图标，缓存一周后整份重取
const MAX_ICON_BYTES = 256 * 1024;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", timeout: 15000, maxBuffer: 8 << 20 }, (error, stdout) => {
      if (error) reject(error); else resolve(stdout);
    });
  });
}

function pngDataUrl(file, fsImpl = fs) {
  try {
    const stat = fsImpl.statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ICON_BYTES) return null;
    return "data:image/png;base64," + fsImpl.readFileSync(file).toString("base64");
  } catch (_) {
    return null;
  }
}

/* ---------------- macOS ---------------- */
function bundleRootMac(p) {
  if (!p) return null;
  const idx = p.indexOf(".app/");
  if (idx >= 0) return p.slice(0, idx + 4);
  if (p.endsWith(".app")) return p;
  return null;
}

// 让系统自己给出应用包的图标（和访达里看到的一致），一次调用处理一批，画成 64×64 PNG。
// 不直接读包里的 .icns：不少新应用的图标打在资源包里，根本没有 .icns 文件。
const MAC_ICON_JXA = String.raw`
ObjC.import('AppKit');
function run(argv) {
  const out = [];
  for (const file of argv) {
    try {
      let target = file;
      if (file.startsWith('pid:')) {
        const parts = file.split(':');
        const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(parts[1]));
        if (!app || Math.floor(app.launchDate.timeIntervalSince1970) !== Number(parts[2])) {
          out.push(''); continue;
        }
        target = ObjC.unwrap(app.bundleURL.path);
        if (!target) { out.push(''); continue; }
      }
      const image = $.NSWorkspace.sharedWorkspace.iconForFile(target);
      const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, 64, 64, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0);
      rep.setSize($.NSMakeSize(64, 64));
      $.NSGraphicsContext.saveGraphicsState;
      try {
        $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
        image.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 64, 64), $.NSZeroRect, $.NSCompositingOperationCopy, 1.0);
      } finally {
        $.NSGraphicsContext.restoreGraphicsState;
      }
      out.push(ObjC.unwrap(rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).base64EncodedStringWithOptions(0)));
    } catch (error) {
      out.push('');
    }
  }
  return JSON.stringify(out);
}`;

/** 按顺序返回 PNG 的 base64，通用图标和缺失路径用 null，提取异常用空串。 */
async function macIcons(bundles) {
  const existing = await Promise.all(bundles.map(async bundle => {
    if (bundle.startsWith("pid:")) return true;
    try { await fs.promises.access(bundle); return true; } catch (_) { return false; }
  }));
  const targets = bundles.filter((_, i) => existing[i]);
  let pngs = [];
  if (targets.length) {
    pngs = JSON.parse(await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_ICON_JXA, "/bin/sh", ...targets]));
  }
  // 用本机 /bin/sh 的图标识别系统统一的可执行文件图标。
  const generic = pngs.shift();
  let next = 0;
  return bundles.map((_, i) => {
    if (!existing[i]) return null;
    const png = pngs[next++];
    return png && png === generic ? null : png;
  });
}

/* ---------------- Windows ---------------- */
// 商店应用的 exe 本身没有图标，图标是安装目录里的 Logo 图片，清单 AppxManifest.xml 里写了文件名。
// 清单里的名字是 Assets\Logo.png，磁盘上实际是 Logo.targetsize-48.png 这类带尺寸后缀的文件。
const APPX_VARIANTS = ["targetsize-48", "targetsize-32", "scale-200", "targetsize-64", "targetsize-256", "scale-150", "scale-100", ""];

function appxIcon(exe, fsImpl = fs) {
  if (!/\\WindowsApps\\/i.test(exe)) return null;
  try {
    let dir = path.win32.dirname(exe);
    let manifest = null;
    for (let depth = 0; depth < 5 && dir && !/\\WindowsApps$/i.test(dir); depth++) {
      const candidate = path.win32.join(dir, "AppxManifest.xml");
      if (fsImpl.existsSync(candidate)) { manifest = candidate; break; }
      dir = path.win32.dirname(dir);
    }
    if (!manifest) return null;
    const xml = fsImpl.readFileSync(manifest, "utf8");
    const relative = path.win32.relative(dir, exe).toLowerCase();
    let logo = "";
    // 一个包里可以有多个应用，优先取 exe 对得上的那一个。
    for (const block of xml.split(/<Application\b/i).slice(1)) {
      const found = block.match(/Square44x44Logo="([^"]+)"/i);
      if (!found) continue;
      const executable = block.match(/\bExecutable="([^"]+)"/i);
      if (executable && path.win32.normalize(executable[1]).toLowerCase() === relative) { logo = found[1]; break; }
    }
    if (!logo || path.win32.isAbsolute(logo) || logo.split(/[\\/]/).includes("..") || !/\.png$/i.test(logo)) return null;
    const logoPath = path.win32.join(dir, logo);
    const ext = path.win32.extname(logoPath);
    const stem = logoPath.slice(0, logoPath.length - ext.length);
    for (const variant of APPX_VARIANTS) {
      const file = variant ? stem + "." + variant + ext : logoPath;
      if (!fsImpl.existsSync(file)) continue;
      const url = pngDataUrl(file, fsImpl);
      if (validIcon(url)) return url;
    }
  } catch (_) { /* 目录没权限读，或清单格式意外，交给 exe 图标兜底 */ }
  return null;
}

/* ---------------- Linux ---------------- */
function linuxDataDirs(env = process.env, home = os.homedir()) {
  const dirs = [
    env.XDG_DATA_HOME || path.join(home, ".local/share"),
    ...String(env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":"),
    "/var/lib/flatpak/exports/share",
    path.join(home, ".local/share/flatpak/exports/share"),
    "/var/lib/snapd/desktop",
  ];
  return [...new Set(dirs.filter(Boolean))];
}

// Exec 行的第一个真正的程序名：跳过 `env VAR=1` 前缀，去掉引号和 %U 之类的占位符。
function desktopExecutable(exec) {
  const tokens = String(exec || "").match(/"[^"]*"|\S+/g) || [];
  const launcher = tokens.findIndex(t => /^(?:.*\/)?(?:flatpak|snap)$/.test(t));
  if (launcher >= 0 && tokens[launcher + 1] === "run") {
    return tokens.slice(launcher + 2).find(t => !t.startsWith("-"))?.toLowerCase() || "";
  }
  for (const raw of tokens) {
    const token = raw.replace(/^"|"$/g, "");
    if (path.posix.basename(token) === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || token.startsWith("%")) continue;
    return token;
  }
  return "";
}

function desktopExecName(exec) {
  return path.posix.basename(desktopExecutable(exec)).toLowerCase();
}

function parseDesktopEntry(text) {
  const entry = {};
  let inMain = false;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (line.startsWith("[")) {
      if (inMain) break;
      inMain = line.trim() === "[Desktop Entry]";
      continue;
    }
    if (!inMain) continue;
    const found = line.match(/^(Exec|Icon|StartupWMClass)\s*=\s*(.*)$/);
    if (found && !(found[1] in entry)) entry[found[1]] = found[2].trim();
  }
  return entry;
}

/** 扫一遍所有 .desktop，建一张「程序名 → 图标名」的表。排在前面的目录优先（用户自己的盖过系统的）。 */
async function buildDesktopIndex(dataDirs, io = fs.promises) {
  const index = new Map();
  const add = (name, icon) => {
    const key = String(name || "").toLowerCase();
    if (key && !index.has(key)) index.set(key, icon);
  };
  for (const dataDir of dataDirs) {
    const appDir = path.join(dataDir, "applications");
    let files = [];
    try { files = await io.readdir(appDir); } catch (_) { continue; }
    for (const file of files) {
      if (!file.endsWith(".desktop")) continue;
      let entry;
      try {
        const source = path.join(appDir, file);
        const stat = await io.stat(source);
        if (!stat.isFile() || stat.size > MAX_ICON_BYTES) continue;
        entry = parseDesktopEntry(await io.readFile(source, "utf8"));
      } catch (_) { continue; }
      if (!entry.Icon) continue;
      const executable = desktopExecutable(entry.Exec);
      if (executable.startsWith("/") && !index.has(executable)) index.set(executable, entry.Icon);
      add(desktopExecName(entry.Exec), entry.Icon);
      add(entry.StartupWMClass, entry.Icon);
      add(file.slice(0, -".desktop".length), entry.Icon);
    }
  }
  return index;
}

const ICON_SIZES = ["64x64", "48x48", "96x96", "128x128", "256x256", "scalable", "32x32", "512x512"];

// 每个主题目录只列举一次，避免为每个进程同步探测数百个候选文件。
async function buildThemeIndex(dataDirs, home) {
  const files = new Map();
  const list = async dir => fs.promises.readdir(dir).catch(() => []);
  async function add(dir) {
    for (const file of await list(dir)) {
      if (/\.(png|svg)$/i.test(file) && !files.has(file)) files.set(file, path.join(dir, file));
    }
  }
  for (const root of [path.join(home, ".icons"), ...dataDirs.map(dir => path.join(dir, "icons"))]) {
    const themes = await list(root);
    for (const theme of ["hicolor", ...themes.filter(t => t !== "hicolor").slice(0, 6)]) {
      if (!themes.includes(theme)) continue;
      for (const size of ICON_SIZES) await add(path.join(root, theme, size, "apps"));
    }
  }
  for (const dir of dataDirs) await add(path.join(dir, "pixmaps"));
  return files;
}

function resolveLinuxIconFile(icon, files) {
  if (!icon) return null;
  if (path.isAbsolute(icon)) return /\.(png|svg)$/i.test(icon) ? icon : null;
  const name = icon.replace(/\.(png|svg|xpm)$/i, "");
  return files.get(name + ".png") || files.get(name + ".svg") || null;
}

function createLinuxResolver(dataDirs = linuxDataDirs(), home = os.homedir()) {
  let index, files, expires = 0;
  return async (key, row) => {
    if (Date.now() >= expires) {
      [index, files] = await Promise.all([buildDesktopIndex(dataDirs), buildThemeIndex(dataDirs, home)]);
      expires = Date.now() + 60000;
    }
    for (const raw of [path.posix.basename(row.path || ""), row.name]) {
      if (!raw) continue;
      const name = raw.toLowerCase().replace(/-bin$|\.bin$/, "");
      const icon = index.get(row.path) || index.get(raw.toLowerCase()) || index.get(name) || name;
      const file = resolveLinuxIconFile(icon, files);
      if (!file) continue;
      try {
        const stat = await fs.promises.stat(file);
        if (!stat.isFile() || !stat.size || stat.size > MAX_ICON_BYTES) continue;
        const mime = /\.svg$/i.test(file) ? "image/svg+xml" : "image/png";
        const url = "data:" + mime + ";base64," + await fs.promises.readFile(file, "base64");
        if (validIcon(url)) return url;
      } catch (_) { /* 文件消失或无权限，继续尝试显示名 */ }
    }
    return null;
  };
}

/* ---------------- 缓存与后台队列 ---------------- */
function iconKeyFor(platform, row) {
  if (!row) return null;
  const p = String(row.path || "");
  if (platform === "darwin") {
    if (p.startsWith("/") && !p.startsWith("//")) {
      const bundle = bundleRootMac(p);
      if (bundle) return bundle;
      if (!row.sys) return p;
    }
    if (row.pid > 1 && row.iconStart) return "pid:" + row.pid + ":" + row.iconStart;
    return null;
  }
  if (platform === "win32") return /^[A-Za-z]:\\.+\.exe$/i.test(p) ? p.toLowerCase() : null;
  return p || (row && row.name) || null;
}

function validIcon(url) {
  if (typeof url !== "string" || url.length > MAX_ICON_BYTES * 4 / 3 + 64) return false;
  if (url.startsWith("data:image/png;base64,iVBORw0KGgo")) {
    const header = Buffer.from(url.slice(22, 54), "base64");
    return header.length === 24 && header.readUInt32BE(16) <= 2048 && header.readUInt32BE(20) <= 2048;
  }
  return url.startsWith("data:image/svg+xml;base64,") &&
    safeSvg(Buffer.from(url.split(",")[1], "base64").toString("utf8"));
}

function safeSvg(text) {
  return /<svg[\s>]/i.test(text) && !/<(?:script|foreignObject)\b|<!ENTITY|@import|(?:href\s*=\s*["']|url\(\s*["']?)(?!#)/i.test(text);
}

/**
 * @param {{ platform?: string, cacheFile?: string, onReady?: (entries: [string,string][]) => void,
 *           fileIcon?: (file: string) => string, winIcons?: (files: string[]) => Promise<string[]> }} options
 */
function createIconProvider(options = {}) {
  const platform = options.platform || process.platform;
  const cacheFile = options.cacheFile === undefined
    ? path.join(os.homedir(), ".cache", "goose-monitor", "icons-v2-" + platform + ".json")
    : options.cacheFile;
  const cache = new Map();
  const failures = new Map();
  const queue = new Map();
  const ready = new Map();
  const linuxResolve = platform === "linux" ? createLinuxResolver() : null;
  let pumping = false;
  let saveTimer = null;
  let readyTimer = null;
  let savedAt = Date.now();
  let bytes = 0;
  const byteLimit = 12 << 20;

  function remember(key, url) {
    bytes += url.length - (cache.get(key)?.length || 0);
    cache.set(key, url);
    while (cache.size > CACHE_LIMIT || bytes > byteLimit) {
      const oldest = cache.keys().next().value;
      bytes -= cache.get(oldest).length;
      cache.delete(oldest);
    }
  }

  if (cacheFile) {
    try {
      if (fs.statSync(cacheFile).size <= byteLimit * 2) {
        const stored = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
        if (Date.now() - stored.savedAt < CACHE_TTL_MS && stored.icons) {
          savedAt = stored.savedAt;
          for (const [key, url] of Object.entries(stored.icons)) {
            if (validIcon(url)) remember(key, url);
          }
        }
      }
    } catch (_) { /* 缓存缺失或损坏时重新提取 */ }
  }

  function scheduleSave() {
    if (!cacheFile || saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      try {
        await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
        const icons = Object.fromEntries([...cache].filter(([key]) => !key.startsWith("pid:")));
        const tmp = cacheFile + "." + process.pid + ".tmp";
        await fs.promises.writeFile(tmp, JSON.stringify({ savedAt, icons }), { mode: 0o600 });
        await fs.promises.rename(tmp, cacheFile);
      } catch (_) { /* 只读目录仍使用内存缓存 */ }
    }, 1500);
  }

  function miss(key, generic = false) {
    const attempts = (failures.get(key)?.attempts || 0) + 1;
    const delay = generic ? 600000 : [2000, 10000, 60000][Math.min(2, attempts - 1)];
    failures.set(key, { attempts, until: Date.now() + delay });
    if (failures.size > 4096) failures.delete(failures.keys().next().value);
  }

  function invalidate(key, url) {
    if (!url || cache.get(key) !== url) return;
    bytes -= url.length;
    cache.delete(key);
    ready.delete(key);
    miss(key);
    scheduleSave();
  }

  function store(key, url) {
    if (!validIcon(url)) { miss(key); return; }
    remember(key, url);
    scheduleSave();
    ready.set(key, url);
    if (readyTimer) return;
    readyTimer = setTimeout(() => {
      readyTimer = null;
      const entries = [...ready];
      ready.clear();
      options.onReady?.(entries);
    }, 100);
  }

  async function extract(batch) {
    if (platform === "linux") {
      for (const [key, row] of batch) {
        let url;
        try { url = await linuxResolve(key, row); } catch (_) {}
        store(key, url);
      }
      return;
    }
    const targets = [];
    for (const [key, row] of batch) {
      const url = platform === "win32" && appxIcon(row.path);
      if (validIcon(url)) store(key, url);
      else targets.push([key, row]);
    }
    if (!targets.length) return;
    let pngs = [];
    try {
      pngs = platform === "darwin"
        ? await macIcons(targets.map(([key]) => key))
        : await options.winIcons?.(targets.map(([, row]) => row.path)) || [];
    } catch (_) { /* 单批失败，尝试宿主接口或在后续采样重试 */ }
    for (const [i, [key, row]] of targets.entries()) {
      if (platform === "darwin" && pngs?.[i] === null && !key.endsWith(".app")) {
        miss(key, true);
        continue;
      }
      let url = pngs?.[i] ? "data:image/png;base64," + pngs[i] : "";
      if (!validIcon(url) && (platform === "win32" || key.endsWith(".app"))) {
        try { url = options.fileIcon?.(platform === "win32" ? row.path : key) || ""; } catch (_) {}
      }
      store(key, url);
    }
  }

  async function pump() {
    pumping = true;
    try {
      while (queue.size) {
        // 在途项保留到提取结束，避免轮询、切换分类时重复入队。
        await new Promise(resolve => setTimeout(resolve, 0));
        const batch = [];
        for (const entry of queue) {
          batch.push(entry);
          if (batch.length === 8) break;
        }
        try { await extract(batch); }
        finally { for (const [key] of batch) queue.delete(key); }
      }
    } finally { pumping = false; }
  }

  function attach(rows) {
    // 同一批优先处理应用包，避免命令行程序延迟首屏应用图标。
    const deferred = [];
    const result = rows.map(row => {
      const key = iconKeyFor(platform, row);
      if (!key) return row;
      const iconUrl = cache.get(key);
      if (!iconUrl && !queue.has(key) && !(failures.get(key)?.until > Date.now())) {
        const source = { path: row.path, name: row.name };
        if (platform === "darwin" && !key.endsWith(".app")) deferred.push([key, source]);
        else queue.set(key, source);
      }
      return { ...row, iconKey: key, iconUrl };
    });
    for (const [key, source] of deferred) queue.set(key, source);
    if (!pumping && queue.size) void pump();
    return result;
  }

  return { attach, invalidate, pending: () => queue.size };
}

module.exports = {
  createIconProvider,
  iconKeyFor,
  bundleRootMac,
  appxIcon,
  desktopExecName,
  parseDesktopEntry,
  buildDesktopIndex,
  resolveLinuxIconFile,
  linuxDataDirs,
};
