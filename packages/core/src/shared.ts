/* 共享纯逻辑：分类定义、格式化、颜色/字形生成、Helper 角色推断。
   这些函数不触碰平台 API，uTools 与浏览器开发 mock 共用。 */
import type { Category, CategoryId, AppRow, GuiSnapshot } from "./types";

export const QUERY_PREF_KEY = "pk_query";
export const CATEGORY_PREF_KEY = "pk_category";
export const CATEGORY_ORDER_PREF_KEY = "pk_category_order";
export const CATEGORY_HIDDEN_PREF_KEY = "pk_hidden_categories";
export const SORT_KEY_PREF_KEY = "pk_sort_key";
export const SORT_DIR_PREF_KEY = "pk_sort_dir";
/** 网络分类单独记，避免与通用排序互相覆盖。 */
export const NET_SORT_KEY_PREF_KEY = "pk_net_sort_key";
export const NET_SORT_DIR_PREF_KEY = "pk_net_sort_dir";
/** GPU 分类单独记，避免与通用排序互相覆盖。 */
export const GPU_SORT_KEY_PREF_KEY = "pk_gpu_sort_key";
export const GPU_SORT_DIR_PREF_KEY = "pk_gpu_sort_dir";

export const ALL_CATEGORIES: Category[] = [
  { id: "all", label: "全部", icon: "list", key: "1" },
  { id: "gui", label: "界面", icon: "monitor", key: "2" },
  { id: "cpu", label: "CPU", icon: "cpu", key: "3" },
  { id: "mem", label: "内存", icon: "memory-stick", key: "4" },
  { id: "gpu", label: "GPU", icon: "cpu", key: "5" },
  { id: "net", label: "网络", icon: "wifi", key: "6" },
  { id: "bg", label: "后台", icon: "server", key: "7" },
];

export function visibleCategories(guiSupported: boolean, gpuSupported: boolean, networkSupported: boolean): Category[] {
  return ALL_CATEGORIES
    .filter((category) => category.id !== "gui" || guiSupported)
    .filter((category) => category.id !== "gpu" || gpuSupported)
    .filter((category) => category.id !== "net" || networkSupported)
    .map((category, index) => ({ ...category, key: String(index + 1) }));
}

const DEFAULT_CATEGORY_ORDER: readonly CategoryId[] = ALL_CATEGORIES.map((c) => c.id);
const VALID_CATEGORY_IDS = new Set<string>(DEFAULT_CATEGORY_ORDER);

/** 规范化完整分类顺序：去重、丢弃未知 id，缺失项按默认顺序补在末尾。 */
export function normalizeCategoryOrder(rawOrder: readonly string[] | null | undefined): CategoryId[] {
  const seen = new Set<CategoryId>();
  const result: CategoryId[] = [];
  if (Array.isArray(rawOrder)) {
    for (const id of rawOrder) {
      if (typeof id === "string" && VALID_CATEGORY_IDS.has(id) && !seen.has(id as CategoryId)) {
        seen.add(id as CategoryId);
        result.push(id as CategoryId);
      }
    }
  }
  for (const id of DEFAULT_CATEGORY_ORDER) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/** 解析持久化的分类顺序字符串；损坏或非法时回落到默认顺序。 */
export function parseCategoryOrder(raw: string | null): CategoryId[] {
  if (!raw) return [...DEFAULT_CATEGORY_ORDER];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return normalizeCategoryOrder(parsed.filter((item): item is string => typeof item === "string"));
    }
  } catch { /* corrupt → default */ }
  return [...DEFAULT_CATEGORY_ORDER];
}

/** 按保存的完整顺序排列当前可见分类，并重新编号快捷键 1..n。 */
export function applyCategoryOrder(categories: readonly Category[], order: readonly CategoryId[]): Category[] {
  const normalized = normalizeCategoryOrder(order);
  const rank = new Map<CategoryId, number>(normalized.map((id, i) => [id, i]));
  return [...categories]
    .sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999))
    .map((category, index) => ({ ...category, key: String(index + 1) }));
}

/** 将新的可见分类顺序写回完整顺序，同时保留隐藏分类的相对位置。 */
export function mergeVisibleCategoryOrder(
  fullOrder: readonly CategoryId[],
  visibleOrder: readonly CategoryId[],
): CategoryId[] {
  const base = normalizeCategoryOrder(fullOrder);
  const visibleIds: CategoryId[] = [];
  const seen = new Set<CategoryId>();
  for (const id of visibleOrder) {
    if (VALID_CATEGORY_IDS.has(id) && !seen.has(id)) {
      seen.add(id);
      visibleIds.push(id);
    }
  }
  let cursor = 0;
  return normalizeCategoryOrder(
    base.map((id) => (seen.has(id) ? visibleIds[cursor++] : id)),
  );
}

/** 解析持久化的隐藏分类列表，始终排除 "all" 以保证「全部」不可隐藏。 */
export function parseHiddenCategories(raw: string | null): CategoryId[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<CategoryId>();
    const result: CategoryId[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item !== "all" && VALID_CATEGORY_IDS.has(item) && !seen.has(item as CategoryId)) {
        seen.add(item as CategoryId);
        result.push(item as CategoryId);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function serializeHiddenCategories(hidden: readonly CategoryId[]): string {
  const seen = new Set<CategoryId>();
  const result: CategoryId[] = [];
  for (const id of hidden) {
    if (id !== "all" && VALID_CATEGORY_IDS.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return JSON.stringify(result);
}

/** 采集失败返回 null，调用方不得将 unknown 当成“没有窗口”。 */
export function rowsForGuiSnapshot(rows: AppRow[], snapshot: GuiSnapshot): AppRow[] | null {
  if (snapshot.status !== "supported") return null;
  const pids = new Set(snapshot.pids);
  return rows.filter((row) => (row.allPids || [row.pid]).some((pid) => pids.has(pid)));
}

/** 静态全量仅供类型/恢复校验；界面实际渲染必须使用 visibleCategories。 */
export const CATEGORIES = ALL_CATEGORIES;

export function restoreCategory(value: string | null, visible = CATEGORIES): Category["id"] {
  return visible.some((category) => category.id === value) ? value as Category["id"] : "all";
}

export function restoreQuery(value: string | null): string {
  return (value ?? "").slice(0, 200);
}

/** Tab / Shift+Tab 在可见分类间循环。 */
export function cycleCategoryIndex(current: number, direction: 1 | -1, length: number): number {
  if (length <= 0) return 0;
  if (current < 0 || current >= length) return direction > 0 ? 0 : length - 1;
  return (current + direction + length) % length;
}

export type ProcessSortKey = "mem" | "cpu" | "procs" | "name" | "gpu" | "network" | "download" | "upload";
export type ProcessSortDir = "asc" | "desc";

const GENERAL_SORT_KEYS: readonly ProcessSortKey[] = ["mem", "cpu", "procs", "name"];
const GPU_SORT_KEYS: readonly ProcessSortKey[] = ["gpu", "cpu", "mem", "procs", "name"];
const NET_SORT_KEYS: readonly ProcessSortKey[] = ["network", "download", "upload", "cpu", "mem", "name"];

export function sortKeysForCategory(cat: Category["id"]): readonly ProcessSortKey[] {
  if (cat === "net") return NET_SORT_KEYS;
  if (cat === "gpu") return GPU_SORT_KEYS;
  return GENERAL_SORT_KEYS;
}

/** 按当前分类校验并恢复排序；非法值回落到该分类默认。 */
export function restoreSort(
  keyRaw: string | null,
  dirRaw: string | null,
  cat: Category["id"],
): { key: ProcessSortKey; dir: ProcessSortDir } {
  const allowed = sortKeysForCategory(cat);
  const key = allowed.includes(keyRaw as ProcessSortKey)
    ? keyRaw as ProcessSortKey
    : (cat === "net" ? "network" : cat === "gpu" ? "gpu" : cat === "cpu" ? "cpu" : "mem");
  const dir: ProcessSortDir = dirRaw === "asc" || dirRaw === "desc"
    ? dirRaw
    : (key === "name" ? "asc" : "desc");
  return { key, dir };
}

/** 默认无选中；第一次向下/向上分别进入首项/末项。 */
export function moveSelection(current: number, direction: -1 | 1, length: number): number {
  if (length <= 0) return -1;
  if (current < 0) return direction > 0 ? 0 : length - 1;
  return Math.max(0, Math.min(length - 1, current + direction));
}

/** 选择身份绑定进程组与其安全快照；结束操作仍用当前行的 snapshotToken 校验。 */
export function processSelectionKey(row: Pick<AppRow, "id" | "snapshotToken">): string {
  return `${row.id}\u0000${row.snapshotToken}`;
}

/** 从选择键取出应用 id（snapshot 段可含任意内容）。 */
export function selectionKeyAppId(selectedKey: string): string {
  const sep = selectedKey.indexOf("\u0000");
  return sep >= 0 ? selectedKey.slice(0, sep) : selectedKey;
}

/**
 * 协调当前选择：
 * 1) 完整键仍在 → 保持；
 * 2) 同 id 仅 snapshot 轮转 → 粘到新键（避免 CPU 排序时选中跳行）；
 * 3) 组消失 → 按原索引附近回退。
 */
export function reconcileSelectionKey(selectedKey: string | null, rows: AppRow[], fallbackIndex = 0): string | null {
  if (rows.length === 0) return null;
  if (selectedKey && rows.some((row) => processSelectionKey(row) === selectedKey)) return selectedKey;
  if (selectedKey) {
    const id = selectionKeyAppId(selectedKey);
    const byId = rows.find((row) => row.id === id);
    if (byId) return processSelectionKey(byId);
  }
  const index = Math.max(0, Math.min(rows.length - 1, fallbackIndex));
  return processSelectionKey(rows[index]);
}

/** Electron / 宿主子输入框转发时常用 Return、Up、Down，统一成标准键名。 */
export function normalizeListKey(key: string): string {
  switch (key) {
    case "Return": return "Enter";
    case "Up": return "ArrowUp";
    case "Down": return "ArrowDown";
    case "Left": return "ArrowLeft";
    case "Right": return "ArrowRight";
    default: return key;
  }
}

export const PRIVACY_POLICY_URL = "https://goose.cooool.top/privacy/";

const PROTECTED_PROCESS_NAMES = new Set([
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

export function isProtectedProcessName(name: string | undefined | null): boolean {
  if (!name) return false;
  const base = name.trim().toLowerCase().replace(/^.*[\\/]/, "");
  return PROTECTED_PROCESS_NAMES.has(base);
}

export type ProcessKillLevel = "normal" | "system" | "forbidden";

/** 第 1 级（绝对禁止）：PID <= 1 或系统关键进程名（含子进程）。 */
export function isCriticalProcess(
  row: Pick<AppRow, "pid" | "name" | "allPids" | "helpers"> | null | undefined,
): boolean {
  if (!row) return false;
  if (row.pid <= 1) return true;
  if (row.allPids?.some((p) => p <= 1)) return true;
  if (isProtectedProcessName(row.name)) return true;
  if (row.helpers?.some((h) => h.pid <= 1 || isProtectedProcessName(h.name))) return true;
  return false;
}

/** 第 2 级（系统进程）：属于系统/后台进程但不属于绝对禁止名单，需组合键结束。 */
export function isSystemProcess(
  row: Pick<AppRow, "pid" | "name" | "sys" | "systemOwned" | "allPids" | "helpers"> | null | undefined,
): boolean {
  if (!row || isCriticalProcess(row)) return false;
  return Boolean(row.sys || row.systemOwned);
}

export function getProcessKillLevel(
  row: Pick<AppRow, "pid" | "name" | "sys" | "systemOwned" | "allPids" | "helpers"> | null | undefined,
): ProcessKillLevel {
  if (!row) return "normal";
  if (isCriticalProcess(row)) return "forbidden";
  if (row.sys || row.systemOwned) return "system";
  return "normal";
}

export function isProtectedProcess(
  row: Pick<AppRow, "pid" | "name" | "sys" | "systemOwned" | "allPids" | "helpers"> | null | undefined,
): boolean {
  return getProcessKillLevel(row) !== "normal";
}

export type EnterTarget = "list" | "search" | "interactive";
/** Enter（含宿主转发的 Return）仅在列表触发结束确认；搜索框与交互控件绝不触发结束。 */
export function shouldTriggerKill(key: string, target: EnterTarget): boolean {
  return normalizeListKey(key) === "Enter" && target === "list";
}

/** 宿主子输入框会转给插件的列表键：回车与上下。打字时光标键仍留给输入框。 */
export function isHostSearchListKey(key: string): boolean {
  const normalized = normalizeListKey(key);
  return normalized === "Enter" || normalized === "ArrowUp" || normalized === "ArrowDown";
}

/** 宿主子输入框空查询时转给插件的展开/收起键：左右方向键。 */
export function isHostExpandListKey(key: string): boolean {
  const normalized = normalizeListKey(key);
  return normalized === "ArrowLeft" || normalized === "ArrowRight";
}

/** 回车结束目标：当前选中，否则第一条可见行。 */
export function resolveKillTarget<T>(selected: T | null | undefined, visible: readonly T[]): T | null {
  return selected ?? visible[0] ?? null;
}

/** 列表回车：仅列表页、且焦点不在交互控件时触发结束确认。 */
export function hostEnterShouldKill(
  key: string,
  page: "list" | "settings",
  targetInteractive: boolean,
): boolean {
  if (page !== "list" || targetInteractive) return false;
  return shouldTriggerKill(key, "list");
}

export interface CenterScrollInput {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  rowTop: number;
  rowHeight: number;
  direction: -1 | 1;
}

/** 键盘选择越过中线时跟随。手动滚动或重排后，优先让离屏选中行回到视野。 */
export function centeredSelectionScroll(input: CenterScrollInput): number {
  const { scrollTop, clientHeight, scrollHeight, rowTop, rowHeight, direction } = input;
  const rowCenter = rowTop + rowHeight / 2;
  const viewportCenter = scrollTop + clientHeight / 2;
  const crossed = direction > 0 ? rowCenter > viewportCenter : rowCenter < viewportCenter;
  const inView = rowTop >= scrollTop && rowTop + rowHeight <= scrollTop + clientHeight;
  if (inView && !crossed) return scrollTop;
  return Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), rowCenter - clientHeight / 2));
}

/** 全局列表快捷键必须避让原生交互元素。 */
export function isInteractiveKeyboardTag(tagName: string, contentEditable = false): boolean {
  if (contentEditable) return true;
  return ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(tagName.toUpperCase());
}

export type SearchInputKeyAction = "native" | "clear" | "navigate" | "expand";

/** 搜索框把 Esc、上下键及空查询时的左右键交给列表，其余输入和光标键保持原生。 */
export function searchInputKeyAction(key: string, isEmpty = false): SearchInputKeyAction {
  const normalized = normalizeListKey(key);
  if (normalized === "Escape") return "clear";
  if (normalized === "ArrowDown" || normalized === "ArrowUp") return "navigate";
  if (isEmpty && (normalized === "ArrowLeft" || normalized === "ArrowRight")) return "expand";
  return "native";
}

export function sortProcessRows(
  rows: AppRow[],
  key: Exclude<ProcessSortKey, "gpu" | "network" | "download" | "upload">,
  direction: ProcessSortDir,
): AppRow[] {
  return [...rows].sort((a, b) => {
    const compared = key === "name"
      ? a.name.localeCompare(b.name)
      : ((a[key] as number) || 0) - ((b[key] as number) || 0);
    return direction === "asc" ? compared : -compared;
  });
}

/** 运行平台，用于显示当前系统对应的修饰键。 */
export type Platform = "mac" | "win" | "linux";

export const platform: Platform = (() => {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/Mac|iPhone|iPad/i.test(ua)) return "mac";
  if (/Win/i.test(ua)) return "win";
  return "linux";
})();

/** 主修饰键字形：mac 用 ⌘，Windows/Linux 用 Ctrl（各自键盘上的实际按键）。 */
export const modKeyLabel: string = platform === "mac" ? "⌘" : "Ctrl";

/** 判断键盘事件是否按下了本平台的主修饰键。 */
export const isModKey = (e: KeyboardEvent | MouseEvent): boolean =>
  platform === "mac" ? e.metaKey : e.ctrlKey;

/** 内存格式化：<1024MB 显示 MB，否则 GB（两位小数）。 */
export const fmtMem = (mb: number): string =>
  mb >= 1024 ? (mb / 1024).toFixed(2) + " GB" : Math.round(mb) + " MB";

/** CPU 一位小数 + %。 */
export const fmtCpu = (n: number): string => n.toFixed(1) + "%";

/** GPU 占比：>=10% 取整，否则一位小数。 */
export const fmtGpu = (pct: number): string => {
  if (!Number.isFinite(pct) || pct < 0) return "0.0%";
  return (pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)) + "%";
};

export function formatListenPorts(ports: number[] | undefined): string {
  if (!ports || !ports.length) return "";
  return ports.join(" ");
}

/** 搜索是否纳入当前界面正在显示的 PID / 端口。 */
export interface SearchVisibility {
  showPid: boolean;
  showPorts: boolean;
}

const DEFAULT_SEARCH_VISIBILITY: SearchVisibility = { showPid: true, showPorts: true };

/** `8101` / `:8101` → 端口数字；非法或超范围返回 null。 */
export function parsePortQuery(query: string): number | null {
  const match = query.trim().match(/^:?(\d+)$/);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/** `:8101` 去掉冒号后再高亮；其它查询原样。 */
export function searchHighlightQuery(query: string): string {
  const q = query.trim();
  return /^:\d+$/.test(q) ? q.slice(1) : q;
}

function numericSearchNeedle(query: string): { needle: string; portOnly: boolean } | null {
  const match = query.trim().match(/^(:?)(\d+)$/);
  if (!match) return null;
  return { needle: match[2], portOnly: match[1] === ":" };
}

function declaredServerPorts(commandLine: string | undefined): string[] {
  if (!commandLine) return [];
  const found: string[] = [];
  const re = /(?:--server\.port=|-Dserver\.port=)(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(commandLine))) found.push(match[1]);
  return found;
}

/** 逐个数字匹配，避免 5173 与 24678 连写后跨端口命中。 */
function fuzzyMatchesAny(values: Array<string | number>, needle: string): boolean {
  return values.some((value) => String(value).length > 0 && fuzzyMatch(String(value), needle));
}

function bestFieldScore(values: Array<string | number>, query: string): number {
  let best = Number.POSITIVE_INFINITY;
  for (const value of values) {
    const text = String(value);
    if (!text) continue;
    best = Math.min(best, fuzzyMatchScore(text, query));
  }
  return best;
}

function portNeedles(row: AppRow): string[] {
  return [
    ...(row.ports || []),
    ...(row.helpers || []).flatMap((hp) => hp.ports || []),
    ...declaredServerPorts(row.commandLine),
  ].map(String);
}

function pidNeedles(row: AppRow): string[] {
  return [row.pid, ...(row.helpers || []).map((hp) => hp.pid)].map(String);
}

/** 名称 + 路径 + 命令行；PID / 端口只在对应显示开关打开时纳入。 */
export function searchHaystack(row: AppRow, visibility: SearchVisibility = DEFAULT_SEARCH_VISIBILITY): string {
  const helpers = (row.helpers || []).map((hp) => [
    hp.name,
    hp.role,
    visibility.showPid ? hp.pid : "",
    visibility.showPorts ? formatListenPorts(hp.ports) : "",
  ].join(" ")).join(" ");
  return [
    row.name,
    row.path,
    visibility.showPid ? row.pid : "",
    visibility.showPorts ? formatListenPorts(row.ports) : "",
    row.commandLine || "",
    helpers,
  ].join(" ");
}

/** 空 query 全通过。纯数字只模糊匹配已显示的端口或 PID；`:8080` 只匹配端口。 */
export function rowMatchesQuery(
  row: AppRow,
  query: string,
  visibility: SearchVisibility = DEFAULT_SEARCH_VISIBILITY,
): boolean {
  const q = query.trim();
  if (!q) return true;
  const numeric = numericSearchNeedle(q);
  if (numeric) {
    if (visibility.showPorts && fuzzyMatchesAny(portNeedles(row), numeric.needle)) return true;
    if (!numeric.portOnly && visibility.showPid && fuzzyMatchesAny(pidNeedles(row), numeric.needle)) return true;
    return false;
  }
  return fuzzyMatch(searchHaystack(row, visibility), q);
}

/** 越小越相关。隐藏的 PID / 端口不参与打分。 */
export function rowSearchScore(
  row: AppRow,
  query: string,
  visibility: SearchVisibility = DEFAULT_SEARCH_VISIBILITY,
): number {
  const q = searchHighlightQuery(query);
  const helperScore = (row.helpers || []).reduce((best, hp) => Math.min(
    best,
    80 + fuzzyMatchScore([
      hp.name,
      hp.role,
      visibility.showPid ? hp.pid : "",
      visibility.showPorts ? formatListenPorts(hp.ports) : "",
    ].join(" "), q),
  ), Number.POSITIVE_INFINITY);
  const scores = [
    fuzzyMatchScore(row.name, q),
    40 + fuzzyMatchScore(row.path, q),
    50 + fuzzyMatchScore(row.commandLine || "", q),
    helperScore,
  ];
  if (visibility.showPid) scores.push(20 + bestFieldScore(pidNeedles(row), q));
  if (visibility.showPorts) scores.push(30 + bestFieldScore(portNeedles(row), q));
  return Math.min(...scores);
}

export const fmtRate = (bytesPerSecond: number): string => {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return "—";
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(bytesPerSecond < 10 * 1024 ? 1 : 0)} KB/s`;
  return `${(bytesPerSecond / 1024 / 1024).toFixed(bytesPerSecond < 10 * 1024 * 1024 ? 1 : 0)} MB/s`;
};

export const sumCpu = (list: AppRow[]): number =>
  list.reduce((a, x) => a + x.cpu, 0);
export const sumMem = (list: AppRow[]): number =>
  list.reduce((a, x) => a + x.mem, 0);

/** 搜索归一化：大小写不敏感，并忽略常见分隔符。 */
export function normalizeSearchText(text: string): string {
  return text.toLowerCase().replace(/[\s._\-/:：\\]+/g, "");
}

function isAsciiWordQuery(text: string): boolean {
  return /^[a-z0-9]+$/.test(normalizeSearchText(text));
}

function fuzzyPartScore(text: string, query: string): number {
  const hay = normalizeSearchText(text);
  const needle = normalizeSearchText(query);
  if (!needle) return 0;
  if (!hay) return Number.POSITIVE_INFINITY;
  if (hay === needle) return 0;
  const index = hay.indexOf(needle);
  if (index === 0) return 4 + (hay.length - needle.length) * 0.01;
  if (index > 0) return 20 + index + (hay.length - needle.length) * 0.01;
  if (isAsciiWordQuery(query)) return Number.POSITIVE_INFINITY;

  let pos = 0;
  let first = -1;
  let last = -1;
  for (let i = 0; i < needle.length; i++) {
    pos = hay.indexOf(needle[i], pos);
    if (pos < 0) return Number.POSITIVE_INFINITY;
    if (first < 0) first = pos;
    last = pos;
    pos += 1;
  }
  return 80 + first + (last - first);
}

/** 模糊匹配：拉丁字母/数字必须连续命中；中文等非拉丁查询保留按字符顺序命中（如 企微 -> 企业微信）。 */
export function fuzzyIncludes(text: string, query: string): boolean {
  return Number.isFinite(fuzzyPartScore(text, query));
}

/** 搜索相关性分数，越小越匹配；不命中返回 Infinity。 */
export function fuzzyMatchScore(text: string, query: string): number {
  const parts = query.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 0;
  let score = 0;
  for (const part of parts) {
    const partScore = fuzzyPartScore(text, part);
    if (!Number.isFinite(partScore)) return Number.POSITIVE_INFINITY;
    score += partScore;
  }
  return score;
}

/** 搜索支持空格分词；每个词都要在同一段文本里模糊命中。 */
export function fuzzyMatch(text: string, query: string): boolean {
  return Number.isFinite(fuzzyMatchScore(text, query));
}

/** 返回原始 text 中应高亮的字符位置；优先连续子串，否则退化为非连续字符高亮。 */
export function fuzzyMatchRanges(text: string, query: string): [number, number][] {
  const parts = query.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return [];
  const ranges: [number, number][] = [];
  const lower = text.toLowerCase();

  for (const part of parts) {
    const needle = normalizeSearchText(part);
    if (!needle) continue;
    let from = 0;
    let matched = false;
    const rawNeedle = part.toLowerCase();
    let index = lower.indexOf(rawNeedle, from);
    while (index >= 0) {
      ranges.push([index, index + part.length]);
      matched = true;
      from = index + part.length;
      index = lower.indexOf(rawNeedle, from);
    }
    if (matched || isAsciiWordQuery(part)) continue;

    let pos = 0;
    const local: [number, number][] = [];
    for (let i = 0; i < needle.length; i++) {
      pos = lower.indexOf(needle[i], pos);
      if (pos < 0) break;
      local.push([pos, pos + 1]);
      pos += 1;
    }
    if (local.length === needle.length) ranges.push(...local);
  }

  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [ranges[0]];
  for (const [start, end] of ranges.slice(1)) {
    const last = merged[merged.length - 1];
    if (start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** 从应用名生成 1-2 字符字形。 */
export function monogramFor(name: string): string {
  const cleaned = name.replace(/\.(app|exe)$/i, "").trim();
  // 取首词的前两个字母（驼峰/空格分隔）
  const words = cleaned.split(/[\s\-_]+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  const w = words[0] || cleaned;
  return w.slice(0, w.length >= 2 ? 2 : 1);
}

/** 从进程名推断 Helper 角色（用于真实进程合并展示）。 */
export function inferRole(procName: string, isMain: boolean): string {
  if (isMain) return "主进程";
  const n = procName.toLowerCase();
  if (n.includes("gpu")) return "GPU";
  if (n.includes("renderer")) return "渲染进程";
  if (n.includes("plugin") || n.includes("extension")) return "扩展宿主";
  if (n.includes("network")) return "网络服务";
  if (n.includes("crashpad") || n.includes("crash")) return "崩溃监控";
  if (n.includes("utility")) return "工具进程";
  if (n.includes("helper")) return "辅助进程";
  return "子进程";
}
