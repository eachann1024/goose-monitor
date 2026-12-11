/* 给进程行配上真实的软件图标，三个系统各有取法：
   - macOS：问系统要应用包的图标（和访达里显示的一样），画成 64×64 PNG。
   - Windows：exe 自带的图标（交给常驻 PowerShell 取）；商店应用读安装目录里的 Logo 图片。
   - Linux：按 .desktop 文件找到图标名，再到图标主题目录里找对应的 PNG / SVG。
   取图标比列进程慢得多，所以列表从不等它：attach 只把已经缓存的图标贴上，没缓存的排进
   后台队列，取到后通知界面重画。结果同时存一份到临时目录，下次打开插件直接就有。 */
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

function fileDataUrl(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ICON_BYTES) return null;
    const mime = /\.svgz?$/i.test(file) ? "image/svg+xml" : "image/png";
    return "data:" + mime + ";base64," + fs.readFileSync(file).toString("base64");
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
      const image = $.NSWorkspace.sharedWorkspace.iconForFile(file);
      const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, 64, 64, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0);
      rep.setSize($.NSMakeSize(64, 64));
      $.NSGraphicsContext.saveGraphicsState;
      $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
      image.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, 64, 64), $.NSZeroRect, $.NSCompositingOperationCopy, 1.0);
      $.NSGraphicsContext.restoreGraphicsState;
      out.push(ObjC.unwrap(rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).base64EncodedStringWithOptions(0)));
    } catch (error) {
      out.push('');
    }
  }
  return JSON.stringify(out);
}`;

/** 给一批应用包路径，按顺序还回 PNG 的 base64；取不到的位置是空串。 */
async function macIcons(bundles) {
  const existing = bundles.map((bundle) => fs.existsSync(bundle));
  const targets = bundles.filter((_, i) => existing[i]);
  let pngs = [];
  if (targets.length) {
    pngs = JSON.parse(await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_ICON_JXA, ...targets]));
  }
  let next = 0;
  return bundles.map((_, i) => (existing[i] ? pngs[next++] || "" : ""));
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
    const exeName = path.win32.basename(exe).toLowerCase();
    let logo = "";
    // 一个包里可以有多个应用，优先取 exe 对得上的那一个。
    for (const block of xml.split(/<Application\b/i).slice(1)) {
      const found = block.match(/Square44x44Logo="([^"]+)"/i);
      if (!found) continue;
      if (!logo) logo = found[1];
      const executable = block.match(/\bExecutable="([^"]+)"/i);
      if (executable && path.win32.basename(executable[1]).toLowerCase() === exeName) { logo = found[1]; break; }
    }
    if (!logo) return null;
    const logoPath = path.win32.join(dir, logo);
    const ext = path.win32.extname(logoPath);
    const stem = logoPath.slice(0, logoPath.length - ext.length);
    for (const variant of APPX_VARIANTS) {
      const file = variant ? stem + "." + variant + ext : logoPath;
      if (!fsImpl.existsSync(file)) continue;
      const url = fileDataUrl(file);
      if (url) return url;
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
function desktopExecName(exec) {
  const tokens = String(exec || "").match(/"[^"]*"|\S+/g) || [];
  for (const raw of tokens) {
    const token = raw.replace(/^"|"$/g, "");
    if (token === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token) || token.startsWith("%")) continue;
    return path.posix.basename(token).toLowerCase();
  }
  return "";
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
function buildDesktopIndex(dataDirs, fsImpl = fs) {
  const index = new Map();
  const add = (name, icon) => {
    const key = String(name || "").toLowerCase();
    if (key && !index.has(key)) index.set(key, icon);
  };
  for (const dataDir of dataDirs) {
    const appDir = path.join(dataDir, "applications");
    let files = [];
    try { files = fsImpl.readdirSync(appDir); } catch (_) { continue; }
    for (const file of files) {
      if (!file.endsWith(".desktop")) continue;
      let entry;
      try { entry = parseDesktopEntry(fsImpl.readFileSync(path.join(appDir, file), "utf8")); } catch (_) { continue; }
      if (!entry.Icon) continue;
      add(desktopExecName(entry.Exec), entry.Icon);
      add(entry.StartupWMClass, entry.Icon);
      add(file.slice(0, -".desktop".length), entry.Icon);
    }
  }
  return index;
}

const ICON_SIZES = ["64x64", "48x48", "96x96", "128x128", "256x256", "scalable", "32x32", "512x512"];

/** 把图标名变成真实文件：绝对路径直接用；否则按主题目录、尺寸、扩展名挨个找，最后找 pixmaps。 */
function resolveLinuxIconFile(icon, dataDirs, home = os.homedir(), fsImpl = fs) {
  if (!icon) return null;
  if (icon.startsWith("/")) return fsImpl.existsSync(icon) && /\.(png|svg)$/i.test(icon) ? icon : null;
  const name = icon.replace(/\.(png|svg|xpm)$/i, "");
  const iconRoots = [path.join(home, ".icons"), ...dataDirs.map((dir) => path.join(dir, "icons"))];
  for (const root of iconRoots) {
    let themes = [];
    try { themes = fsImpl.readdirSync(root); } catch (_) { continue; }
    // hicolor 是应用自己装图标的标准位置，放最前；其余主题最多再看几个，免得在大量主题里空转。
    themes = ["hicolor", ...themes.filter((theme) => theme !== "hicolor").slice(0, 6)];
    for (const theme of themes) {
      for (const size of ICON_SIZES) {
        for (const ext of [".png", ".svg"]) {
          const file = path.join(root, theme, size, "apps", name + ext);
          if (fsImpl.existsSync(file)) return file;
        }
      }
    }
  }
  for (const dir of ["/usr/share/pixmaps", "/usr/local/share/pixmaps"]) {
    for (const ext of [".png", ".svg"]) {
      const file = path.join(dir, name + ext);
      if (fsImpl.existsSync(file)) return file;
    }
  }
  return null;
}

function createLinuxResolver(dataDirs = linuxDataDirs(), home = os.homedir()) {
  let index = null;
  return (key, row) => {
    if (!index) index = buildDesktopIndex(dataDirs);
    const names = [path.posix.basename(String(row.path || "")), row.name]
      .map((value) => String(value || "").toLowerCase()).filter(Boolean);
    for (const name of names) {
      const icon = index.get(name) || index.get(name.replace(/-bin$|\.bin$/, ""));
      if (!icon) continue;
      const file = resolveLinuxIconFile(icon, dataDirs, home);
      const url = file && fileDataUrl(file);
      if (url) return url;
    }
    return null;
  };
}

/* ---------------- 缓存与后台队列 ---------------- */
function iconKeyFor(platform, row) {
  const p = String((row && row.path) || "");
  if (platform === "darwin") return bundleRootMac(p);
  if (platform === "win32") return /^[A-Za-z]:\\.+\.exe$/i.test(p) ? p.toLowerCase() : null;
  return p || (row && row.name) || null;
}

/**
 * @param {{ platform?: string, cacheFile?: string, onReady?: () => void,
 *           winIcons?: (files: string[]) => Promise<string[]> }} options
 * winIcons：给一批 exe 路径，按顺序还回 PNG 的 base64（没有图标的位置是空串）。
 */
function createIconProvider(options = {}) {
  const platform = options.platform || process.platform;
  const cacheFile = options.cacheFile === undefined
    ? path.join(os.tmpdir(), "goose-monitor-icons-v1-" + platform + ".json")
    : options.cacheFile;
  const cache = new Map(); // 键 -> data URL；取不到的记 null，这次运行内不再重试
  const queue = new Map(); // 键 -> 行（只留取图标要用的字段）
  let pumping = false;
  let savedAt = Date.now();
  let saveTimer = null;
  let readyTimer = null;
  const linuxResolve = platform === "linux" ? createLinuxResolver() : null;

  if (cacheFile) {
    try {
      const stored = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (stored && Date.now() - stored.savedAt < CACHE_TTL_MS && stored.icons) {
        savedAt = stored.savedAt;
        for (const [key, url] of Object.entries(stored.icons)) {
          if (typeof url === "string" && url.startsWith("data:image/")) cache.set(key, url);
        }
      }
    } catch (_) { /* 第一次运行或文件损坏，从空缓存开始 */ }
  }

  function scheduleSave() {
    if (!cacheFile || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const icons = {};
      for (const [key, url] of cache) if (url) icons[key] = url;
      const tmp = cacheFile + "." + process.pid + ".tmp";
      fs.writeFile(tmp, JSON.stringify({ savedAt, icons }), (error) => {
        if (error) return;
        fs.rename(tmp, cacheFile, () => {});
      });
    }, 1500);
  }

  // 图标是一批批到的，攒 300 毫秒通知一次，界面不用为每个图标重画一遍。
  function notifyReady() {
    if (readyTimer || typeof options.onReady !== "function") return;
    readyTimer = setTimeout(() => {
      readyTimer = null;
      try { options.onReady(); } catch (_) {}
    }, 300);
  }

  function store(key, url) {
    cache.set(key, url || null);
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
    if (url) { scheduleSave(); notifyReady(); }
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.size) {
        if (platform === "win32") {
          const batch = [...queue.entries()].slice(0, 16);
          for (const [key] of batch) queue.delete(key);
          const viaWorker = [];
          for (const [key, row] of batch) {
            const url = appxIcon(row.path);
            if (url) store(key, url); else viaWorker.push([key, row]);
          }
          if (viaWorker.length && options.winIcons) {
            let pngs = [];
            try { pngs = await options.winIcons(viaWorker.map(([, row]) => row.path)); } catch (_) { pngs = []; }
            viaWorker.forEach(([key], i) => store(key, pngs[i] ? "data:image/png;base64," + pngs[i] : null));
          } else {
            for (const [key] of viaWorker) store(key, null);
          }
        } else if (platform === "darwin") {
          const batch = [...queue.keys()].slice(0, 8);
          for (const key of batch) queue.delete(key);
          let pngs = [];
          try { pngs = await macIcons(batch); } catch (_) { pngs = []; }
          batch.forEach((key, i) => store(key, pngs[i] ? "data:image/png;base64," + pngs[i] : null));
        } else {
          const batch = [...queue.entries()].slice(0, 8);
          for (const [key, row] of batch) {
            queue.delete(key);
            let url = null;
            try { url = linuxResolve(key, row); } catch (_) {}
            store(key, url);
          }
          // 读文件是同步的，每批让一次事件循环，界面不卡。
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
    } finally {
      pumping = false;
    }
  }

  /** 同步：有缓存的行立刻带上 iconUrl，没缓存的排队后台取。从不等待。 */
  function attach(rows) {
    for (const row of rows) {
      const key = iconKeyFor(platform, row);
      if (!key) continue;
      if (cache.has(key)) {
        const url = cache.get(key);
        if (url) row.iconUrl = url;
      } else if (!queue.has(key)) {
        queue.set(key, { path: row.path, name: row.name });
      }
    }
    if (queue.size) void pump();
    return rows;
  }

  return { attach, pending: () => queue.size + (pumping ? 1 : 0) };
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
