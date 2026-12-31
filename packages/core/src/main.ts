/* ProcKill 主应用 —— 原生 TS 紧凑数据表（行内进程树 + Helper 合并）。
   由 bridge 驱动真实数据；浏览器无后端时走动态 mock。

   渲染策略（关键，去闪烁）：
   - 骨架（toolbar/main/滚动区）只 mount() 一次，永不销毁。
   - 之后所有刷新走 update*()，只改文本/样式/类，不重建 DOM。
   - 列表用 id→节点 的增量 diff：复用已有行、新增缺失行、移除消失行、
     只移动真正错位的节点。轮询刷新时 DOM 身份不变 → 数值跳动但绝不闪烁。 */
import "./styles_guard";
import "../styles/cat-menu.css";
import { detectBridge, usesEmbeddedSearch, type PlatformBridge } from "./bridge";
import type { AppRow, Category, CategoryId, GpuAppUsage, NetworkAppUsage, RestartSource } from "./types";
import { layoutForCat, metricHdrLabel, type MetricCol } from "./category-layout";
import {
  visibleCategories,
  CATEGORY_PREF_KEY,
  CATEGORY_ORDER_PREF_KEY,
  CATEGORY_HIDDEN_PREF_KEY,
  QUERY_PREF_KEY,
  SORT_KEY_PREF_KEY,
  SORT_DIR_PREF_KEY,
  NET_SORT_KEY_PREF_KEY,
  NET_SORT_DIR_PREF_KEY,
  GPU_SORT_KEY_PREF_KEY,
  GPU_SORT_DIR_PREF_KEY,
  fmtMem,
  fmtCpu,
  fmtGpu,
  fmtRate,
  formatListenPorts,
  isModKey,
  rowMatchesQuery,
  matchesOnlyHelper,
  rowSearchScore,
  searchHighlightQuery,
  moveSelection,
  sortProcessRows,
  processSelectionKey,
  reconcileSelectionKey,
  restoreCategory,
  restoreQuery,
  restoreSort,
  cycleCategoryIndex,
  rowsForGuiSnapshot,
  searchInputKeyAction,
  shouldTriggerKill,
  normalizeListKey,
  isHostSearchListKey,
  isHostExpandListKey,
  centeredSelectionScroll,
  parseCategoryOrder,
  applyCategoryOrder,
  mergeVisibleCategoryOrder,
  parseHiddenCategories,
  serializeHiddenCategories,
  isCriticalProcess,
  type ProcessSortKey,
  type ProcessSortDir,
} from "./shared";
import { icon } from "./icons";
import { buildFeedbackPage, mountFeedback, type FeedbackPageRefs } from "./feedback";
import { appIcon, kbd, h, highlight } from "./atoms";
import { denyKillFx, dropLeavingRows, isLeavingRow, startKillFx, type KillFxTarget } from "./kill-fx";
import {
  SHOW_PID_PREF_KEY,
  SHOW_PORTS_PREF_KEY,
  persistBool,
  restoreDisplayPrefs,
  portsVisibleOnPage,
  buildSettingsPage,
  type DisplayPrefKey,
  type SettingsPageRefs,
} from "./settings";
import {
  THEME_PREF_KEY,
  applyDataTheme,
  installSystemThemeWatch,
  resolveEffectiveTheme,
  resolveThemeState,
  type ThemePref,
  type UiTheme,
} from "./theme";
import {
  flush,
  initTelemetry,
  track,
} from "./telemetry";

type TelemetryView = "process" | "window" | "network" | "gpu";

function viewKind(cat: CategoryId): TelemetryView {
  if (cat === "gui") return "window";
  if (cat === "net") return "network";
  if (cat === "gpu") return "gpu";
  return "process";
}

type SortKey = ProcessSortKey;
type SortDir = ProcessSortDir;

// 列布局：category-layout.ts（每 tab 一套列）
const REFRESH_MS = 2000;

interface State {
  cat: CategoryId;
  sortKey: SortKey;
  sortDir: SortDir;
  selectedKey: string | null;
  expanded: Set<string>;
  query: string;
  list: AppRow[]; // 当前分类的原始（未排序未过滤）列表
  loading: boolean;
  loadError: string | null;
  networkUsage: Map<string, NetworkAppUsage>;
  gpuUsage: Map<string, GpuAppUsage>;
  theme: UiTheme;
  themePref: ThemePref;
  page: "list" | "settings" | "feedback";
  showPid: boolean;
  showPorts: boolean;
}

// 一行复用的节点引用集合（增量更新时按需改这些子节点）。
interface RowRefs {
  wrap: HTMLElement;      // 整组容器（主行 + 展开的 helper 行）
  row: HTMLElement;       // 主行
  caret: HTMLButtonElement; // 展开箭头容器
  nameCol: HTMLElement;
  nameLine: HTMLElement;  // 名称行
  pathLine: HTMLElement;  // hover 才显示的 PID
  portsLine: HTMLElement; // 服务端口
  procWrap: HTMLElement;
  procVal: HTMLElement; // 进程数或路径
  cpuCol: HTMLElement;
  cpuVal: HTMLElement;
  memCol: HTMLElement;
  memVal: HTMLElement;
  gpuCol: HTMLElement;
  gpuVal: HTMLElement;
  downloadCol: HTMLElement;
  downloadVal: HTMLElement;
  uploadCol: HTMLElement;
  uploadVal: HTMLElement;
  helperBox: HTMLElement; // helper 行的挂载容器
  iconHolder: HTMLElement;
  renderedIcon?: string;
  helpers: HelperRefs[];
  layoutKey: string;
  app?: AppRow;
  highlightQuery?: string;
  showPid?: boolean;
  showPorts?: boolean;
  expanded?: boolean;
  selected?: boolean;
}

interface HelperRefs {
  row: HTMLElement;
  name: HTMLElement;
  role: HTMLElement;
  ports: HTMLElement;
  pid: HTMLElement;
  cpu?: HTMLElement;
  mem?: HTMLElement;
}

function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

function setHighlightedText(el: HTMLElement, text: string, query: string, queryChanged: boolean): void {
  if (queryChanged || el.textContent !== text) el.replaceChildren(highlight(text, query));
}

type RowFocusAction = "expand";
interface RowFocusSnapshot { key: string; appId: string | null; action: RowFocusAction }

const INTERACTIVE_SELECTOR = "input, textarea, select, button, a, [contenteditable]:not([contenteditable='false']), [role='button'], [role='checkbox'], [role='tab'], [role='menuitem']";

type RestartParent = Extract<RestartSource, { parent: unknown }>["parent"];

class ProcKillApp {
  private locating?: RestartParent;
  // undefined 允许普通选择回退，null 在重启后等待用户明确选择。
  private locatedKey?: string | null;
  private bridge: PlatformBridge;
  private supportedCategories: Category[] = [];
  private hiddenCategories = new Set<CategoryId>();
  private categories: Category[] = [];
  private categoryOrder: CategoryId[] = [];
  private cancelTabDrag: (() => void) | null = null;
  private tabsEl!: HTMLElement;
  private catMenuEl: HTMLElement | null = null;
  private savedCategory: CategoryId;
  private root: HTMLElement;
  private s: State;
  private refreshTimer: number | null = null;
  private refreshInFlight = false;
  private pageSuspended = false;
  private toastTimer: number | null = null;
  private pendingExpandScrollId: string | null = null;
  private selectionFallbackIndex = 0;
  private safeCaretNav = false;
  private loadSeq = 0;
  // 仅过滤已结束的快照，同组重启或 PID 复用后立即显示新实例。
  private recentlyKilled = new Map<string, number>();
  private static readonly KILL_MASK_MS = 4000;
  private killingId: string | null = null;
  private static readonly NETWORK_CADENCE_MS = 5000;

  // ---- 持久骨架节点引用（mount 后填充，永不为 null）----
  private win!: HTMLElement;
  private liveEl!: HTMLElement;
  private closeHint!: HTMLButtonElement;
  private closeHintKbd!: HTMLElement;
  private closeHintText!: Text;
  private categoryBtns: Record<string, { btn: HTMLElement; label: HTMLElement; key: HTMLElement }> = {};
  private searchBar!: HTMLElement;
  private searchInput!: HTMLInputElement;
  private scroll!: HTMLElement;
  private headGrid!: HTMLElement;
  private emptyEl!: HTMLElement;
  private skeletonEl!: HTMLElement;
  private listMain!: HTMLElement;
  private listToolbar!: HTMLElement;
  private settingsPage!: SettingsPageRefs;
  private feedbackPage!: FeedbackPageRefs;
  private settingsBtn!: HTMLButtonElement;

  // 是否运行在 uTools 环境（用于叠加 uTools 专属视觉）
  private get isUtools(): boolean { return this.bridge.name === "utools"; }
  private get usesEmbeddedSearch(): boolean { return usesEmbeddedSearch(this.bridge.name); }

  // 列表行复用表（当前挂载在列表中的行 + 切换分类时暂存的离屏行）
  private rows = new Map<string, RowRefs>();
  private rowCache = new Map<string, RowRefs>();
  private static readonly ROW_CACHE_LIMIT = 240;
  private activeLayoutKey = "";

  constructor(root: HTMLElement, bridge: PlatformBridge) {
    this.root = root;
    this.bridge = bridge;
    // uTools 插件窗口高度由宿主动态决定，height:100% 链可能塌缩导致列表滚不动；
    // 打上标记后 CSS 改用 100vh 固定视口高度，确保滚动区能正确收敛并响应滚轮。
    if (this.bridge.name === "utools") document.body.classList.add("utools");
    const { theme, themePref } = resolveThemeState(
      this.bridge.getPref(THEME_PREF_KEY),
      this.isUtools,
    );
    const initialCategory = restoreCategory(this.bridge.getPref(CATEGORY_PREF_KEY));
    this.savedCategory = initialCategory;
    const sortPrefs = this.readSortPrefs(initialCategory);
    const initialSort = restoreSort(sortPrefs.key, sortPrefs.dir, initialCategory);
    const display = restoreDisplayPrefs(
      this.bridge.getPref(SHOW_PID_PREF_KEY),
      this.bridge.getPref(SHOW_PORTS_PREF_KEY),
    );
    this.s = {
      cat: initialCategory,
      sortKey: initialSort.key,
      sortDir: initialSort.dir,
      // 每次打开都从当前结果的第一行开始；进程快照变化时仍由会话内选择键保持稳定。
      selectedKey: null,
      expanded: new Set(),
      query: restoreQuery(this.bridge.getPref(QUERY_PREF_KEY)),
      list: [],
      loading: true,
      loadError: null,
      networkUsage: new Map(),
      gpuUsage: new Map(),
      theme,
      themePref,
      page: "list",
      showPid: display.showPid,
      showPorts: display.showPorts,
    };
    this.refreshResolvedTheme();
    this.installTelemetry();
  }

  private telemetryModule(): string {
    return this.s.page === "list" ? viewKind(this.s.cat) : this.s.page;
  }

  private installTelemetry(): void {
    // 清理旧版存放在 utools.dbStorage 的 goose:telemetry:v1
    try {
      (window as { utools?: { dbStorage?: { removeItem?(k: string): void } } }).utools?.dbStorage?.removeItem?.("goose:telemetry:v1");
    } catch { /* ignore */ }
    initTelemetry({
      project: "monitor",
      defaultEnabled: this.isUtools,
      version: __APP_VERSION__,
      theme: () => this.s.theme,
      osVersion: () => this.bridge.getOsVersion?.() ?? "",
      arch: () => this.bridge.getArch?.() ?? "",
      module: () => this.telemetryModule(),
    });
  }

  private trackOpen(): void {
    track("app.open");
  }

  private refreshResolvedTheme(): void {
    this.s.theme = resolveEffectiveTheme(this.s.themePref, this.isUtools);
    const extra = this.win ? [this.win] : undefined;
    applyDataTheme(this.s.theme, extra);
  }

  private installThemeWatch(): void {
    installSystemThemeWatch(() => {
      if (this.s.themePref !== "auto") return;
      this.refreshResolvedTheme();
      this.update();
    });
  }

  private syncAutoTheme(): void {
    if (this.s.themePref !== "auto") return;
    const next = resolveEffectiveTheme("auto", this.isUtools);
    if (next !== this.s.theme) {
      this.refreshResolvedTheme();
      this.update();
    }
  }

  // 切换排序列时重置方向：名称默认升序（A→Z），数字列默认降序（大→小）。
  private setSortKey(key: SortKey): void {
    this.s.sortKey = key;
    this.s.sortDir = key === "name" ? "asc" : "desc";
    this.persistSort();
  }

  private persistSort(): void {
    this.invalidateVisible();
    if (this.s.cat === "net") {
      this.bridge.setPref(NET_SORT_KEY_PREF_KEY, this.s.sortKey);
      this.bridge.setPref(NET_SORT_DIR_PREF_KEY, this.s.sortDir);
      return;
    }
    if (this.s.cat === "gpu") {
      this.bridge.setPref(GPU_SORT_KEY_PREF_KEY, this.s.sortKey);
      this.bridge.setPref(GPU_SORT_DIR_PREF_KEY, this.s.sortDir);
      return;
    }
    this.bridge.setPref(SORT_KEY_PREF_KEY, this.s.sortKey);
    this.bridge.setPref(SORT_DIR_PREF_KEY, this.s.sortDir);
  }

  private readSortPrefs(cat: CategoryId): { key: string | null; dir: string | null } {
    if (cat === "net") {
      return {
        key: this.bridge.getPref(NET_SORT_KEY_PREF_KEY) ?? this.bridge.getPref(SORT_KEY_PREF_KEY),
        dir: this.bridge.getPref(NET_SORT_DIR_PREF_KEY) ?? this.bridge.getPref(SORT_DIR_PREF_KEY),
      };
    }
    if (cat === "gpu") {
      return {
        key: this.bridge.getPref(GPU_SORT_KEY_PREF_KEY) ?? this.bridge.getPref(SORT_KEY_PREF_KEY),
        dir: this.bridge.getPref(GPU_SORT_DIR_PREF_KEY) ?? this.bridge.getPref(SORT_DIR_PREF_KEY),
      };
    }
    return {
      key: this.bridge.getPref(SORT_KEY_PREF_KEY),
      dir: this.bridge.getPref(SORT_DIR_PREF_KEY),
    };
  }

  private applySortForCategory(cat: CategoryId): void {
    const prefs = this.readSortPrefs(cat);
    const next = restoreSort(prefs.key, prefs.dir, cat);
    this.s.sortKey = next.key;
    this.s.sortDir = next.dir;
    this.invalidateVisible();
    if (next.key !== prefs.key || next.dir !== prefs.dir) this.persistSort();
  }

  // ---------- 派生数据 ----------
  private sortList(list: AppRow[]): AppRow[] {
    const { sortKey, sortDir } = this.s;
    const sorted = sortKey === "gpu"
      ? [...list].sort((a, b) => {
          const ua = this.s.gpuUsage.get(processSelectionKey(a));
          const ub = this.s.gpuUsage.get(processSelectionKey(b));
          const pa = ua ? ua.gpuPct : -1;
          const pb = ub ? ub.gpuPct : -1;
          if (pa !== pb) return (sortDir === "asc" ? 1 : -1) * (pa - pb);
          const ta = ua ? ua.gpuTimeSec : -1;
          const tb = ub ? ub.gpuTimeSec : -1;
          return (sortDir === "asc" ? 1 : -1) * (ta - tb);
        })
      : sortKey === "network" || sortKey === "download" || sortKey === "upload"
      ? [...list].sort((a, b) => {
          const usage = (row: AppRow) => this.s.networkUsage.get(processSelectionKey(row));
          const value = (row: AppRow) => {
            const item = usage(row);
            if (!item) return -1;
            if (sortKey === "download") return item.downloadBps;
            if (sortKey === "upload") return item.uploadBps;
            return item.downloadBps + item.uploadBps;
          };
          return (sortDir === "asc" ? 1 : -1) * (value(a) - value(b));
        })
      : sortProcessRows(list, sortKey, sortDir);
    return sorted;
  }

  private visibleCache: AppRow[] | null = null;
  private get visible(): AppRow[] {
    if (this.visibleCache) return this.visibleCache;
    const { list, query, showPid, showPorts, cat } = this.s;
    const q = query.trim();
    if (!q) return this.visibleCache = this.sortList(list);

    const visibility = { showPid, showPorts: portsVisibleOnPage(showPorts, cat) };
    const matches = list.filter((row) => rowMatchesQuery(row, q, visibility));
    const ranked = this.sortList(matches).map((row) => ({ row, score: rowSearchScore(row, q, visibility) }));
    ranked.sort((a, b) => a.score - b.score);
    return this.visibleCache = ranked.map(({ row }) => row);
  }
  private invalidateVisible(): void { this.visibleCache = null; }

  private selectedIndex(rows: AppRow[]): number {
    const key = this.s.selectedKey;
    if (!key) return -1;
    // 轮询或排序可能改变位置，只有进程组和快照都匹配时才复用索引。
    const index = this.selectionFallbackIndex;
    if (rows[index] && processSelectionKey(rows[index]) === key) return index;
    return rows.findIndex((row) => processSelectionKey(row) === key);
  }

  private get selApp(): AppRow | null {
    const rows = this.visible;
    return rows[this.selectedIndex(rows)] ?? null;
  }

  // ---------- 数据加载 ----------
  private get canRefresh(): boolean {
    return this.s.page === "list" && !document.hidden && !this.pageSuspended &&
      !(this.isUtools && (window as Window & { __prockillHostInactive?: boolean }).__prockillHostInactive);
  }

  private stopPolling(): void {
    ++this.loadSeq;
    this.locating = undefined;
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private requestRefresh(): void {
    this.stopPolling();
    if (this.canRefresh && !this.refreshInFlight) void this.load();
  }

  // 切换分类触发刷新：若已有一次采集在途，不作废它，等它回来直接按新分类复用结果。
  private requestCategoryRefresh(): void {
    if (!this.canRefresh) {
      this.stopPolling();
      return;
    }
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (!this.refreshInFlight) void this.load();
  }

  private installPollingLifecycle(): void {
    document.addEventListener("visibilitychange", () => this.requestRefresh());
    window.addEventListener("pagehide", () => {
      this.pageSuspended = true;
      this.stopPolling();
    });
    window.addEventListener("pageshow", () => {
      if (!this.pageSuspended) return;
      this.pageSuspended = false;
      this.requestRefresh();
    });
  }

  private scheduleRefresh(delay: number): void {
    if (!this.canRefresh) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      if (this.canRefresh) void this.load();
    }, delay);
  }

  // 同一时刻只采集一次；kill/隐藏后丢弃旧结果，仅切换分类时复用刚采回的新快照。
  private async load(): Promise<void> {
    if (this.killingId) {
      this.scheduleRefresh(REFRESH_MS);
      return;
    }
    this.refreshInFlight = true;
    const seq = this.loadSeq;
    const cat = this.s.cat;
    const sampleStart = performance.now();
    let appliedCurrentCat = false;
    try {
      const parent = this.locating;
      if (parent) {
        try {
          const rows = await this.bridge.listProcesses("all");
          if (seq !== this.loadSeq || parent !== this.locating || !this.canRefresh) return;
          const source = rows.find(r => r.id === parent.id && r.snapshotToken === parent.snapshotToken &&
            r.allPids?.includes(parent.pid));
          if (!source) {
            this.killNotice("父应用已退出或快照已变化，未定位", "error");
            return;
          }
          this.setQuery("");
          this.applyCategory("all");
          this.s.list = rows;
          this.s.loading = false;
          this.s.loadError = null;
          this.invalidateVisible();
          this.locatedKey = this.s.selectedKey = processSelectionKey(source);
          this.update();
          this.scroll.focus({ preventScroll: true });
          const ref = this.rows.get(source.id);
          if (ref) this.scrollToSelection(ref.row, 1);
          this.killNotice(`已定位「${source.name}」。如需退出，请点击关闭按钮`, "success");
          if (this.isUtools) {
            try { window.utools?.setSubInputValue?.(""); } catch { /* 宿主输入框可能不可用 */ }
          }
        } catch {
          if (parent === this.locating) this.killNotice("无法核实父应用，请刷新后重试", "error");
        } finally {
          if (parent === this.locating) this.locating = undefined;
        }
        return;
      }
      let list: AppRow[];
      let allForGui: AppRow[] | null = null;
      let networkApps: NetworkAppUsage[] | undefined;
      let gpuApps: GpuAppUsage[] | undefined;
      if (cat === "gui") {
        const [all, snapshot] = await Promise.all([
          this.bridge.listProcesses("all"),
          this.bridge.getGuiSnapshot(),
        ]);
        allForGui = all;
        const matched = rowsForGuiSnapshot(all, snapshot);
        if (!matched) throw new Error(snapshot.error || "可见窗口采集失败");
        list = matched;
      } else if (cat === "gpu") {
        const snapshot = await this.bridge.getGpuSnapshot();
        if (snapshot.status !== "supported") throw new Error(snapshot.error || "GPU 采样失败");
        gpuApps = snapshot.apps;
        list = gpuApps.map((item) => item.app);
      } else if (cat === "net") {
        const snapshot = await this.bridge.getNetworkSnapshot();
        if (snapshot.status !== "supported") throw new Error(snapshot.error || "网络采样失败");
        networkApps = snapshot.apps;
        list = networkApps.map((item) => item.app);
      } else {
        list = await this.bridge.listProcesses(cat);
      }
      // 期间发生了 kill / 隐藏 / 显式重刷 → 丢弃过期结果。
      if (seq !== this.loadSeq || !this.canRefresh || this.killingId) return;
      const targetCat = this.s.cat;
      if (cat !== targetCat) {
        if (cat === "net" || targetCat === "net" || cat === "gpu" || targetCat === "gpu") return;
        if (targetCat === "gui") {
          const allRows = allForGui ?? this.bridge.getCachedProcesses?.("all") ?? (cat === "all" ? list : null);
          if (!allRows) return;
          const snapshot = await this.bridge.getGuiSnapshot();
          if (seq !== this.loadSeq || this.s.cat !== "gui" || !this.canRefresh || this.killingId) return;
          const matched = rowsForGuiSnapshot(allRows, snapshot);
          if (!matched) throw new Error(snapshot.error || "可见窗口采集失败");
          list = matched;
        } else {
          const adapted = this.bridge.getCachedProcesses?.(targetCat);
          if (!adapted) return;
          list = adapted;
        }
      }
      this.rememberSelectionIndex();
      if (networkApps && targetCat === "net") {
        this.s.networkUsage = new Map(networkApps.map((item) => [processSelectionKey(item.app), item]));
      }
      if (gpuApps && targetCat === "gpu") {
        this.s.gpuUsage = new Map(gpuApps.map((item) => [processSelectionKey(item.app), item]));
      }
      this.s.list = this.maskKilled(list);
      this.invalidateVisible();
      this.s.loading = false;
      this.s.loadError = null;
      appliedCurrentCat = true;
      this.update();
    } catch (e) {
      if (seq !== this.loadSeq || cat !== this.s.cat) return;
      console.error("[ProcKill] load failed", e);
      this.s.loading = false;
      const message = cat === "net" ? "网络采样失败，已保留上次结果" :
        cat === "gpu" ? "GPU 采样失败，已保留上次结果" :
        cat === "gui" ? "可见窗口刷新失败，已保留上次结果" :
        "读取进程失败，请检查权限后重试";
      this.s.loadError = message;
      if (this.s.list.length) this.toast(message);
      this.update();
    } finally {
      this.refreshInFlight = false;
      const cadence = this.s.cat === "net" ? ProcKillApp.NETWORK_CADENCE_MS : REFRESH_MS;
      const delay = seq === this.loadSeq && (appliedCurrentCat || cat === this.s.cat)
        ? Math.max(REFRESH_MS, cadence - (performance.now() - sampleStart))
        : 0;
      this.scheduleRefresh(delay);
    }
  }

  // ---------- 进程动作 ----------
  private killFxTarget(ref: RowRefs): KillFxTarget {
    return {
      wrap: ref.wrap, icon: ref.iconHolder, nameCol: ref.nameCol,
      values: [ref.procVal, ref.cpuVal, ref.memVal, ref.gpuVal, ref.downloadVal, ref.uploadVal],
    };
  }

  private async doKill(app: AppRow): Promise<void> {
    if (this.killingId) return;
    this.rememberSelectionIndex();
    this.locating = undefined;
    this.locatedKey = undefined;
    this.killingId = app.id;
    ++this.loadSeq;
    this.hideKillNotice();
    this.announce(`正在关闭「${app.name}」`);
    this.update();
    const ref = this.rows.get(app.id);
    ref?.wrap.scrollIntoView({ block: "nearest" });
    const fx = ref && startKillFx(this.killFxTarget(ref));
    try {
      const res = await this.bridge.killProcess(app);
      if (res.ok) {
        // 残影脱离复用表，随后的刷新不会再更新或缓存它。
        const left = fx?.leave() ?? false;
        if (left) this.rows.delete(app.id);
        const key = processSelectionKey(app);
        this.recentlyKilled.set(key, performance.now() + ProcKillApp.KILL_MASK_MS);
        this.s.list = this.s.list.filter((row) => processSelectionKey(row) !== key);
        if (!this.s.list.some((row) => row.id === app.id)) this.s.expanded.delete(app.id);
        if (res.restarts?.length) {
          this.locatedKey = null;
          const details = res.restarts.map(r => `新 PID ${r.pid}，` + ("parent" in r
            ? `父应用「${r.parent.name}」(PID ${r.parent.pid})` : `托管服务 ${r.service}`));
          const first = res.restarts[0];
          this.killNotice(`「${app.name}」原实例已退出。${details.join("；")}`, "restart",
            "parent" in first ? first.parent : undefined);
        } else if (left) this.announce(`已关闭「${app.name}」`);
        // 等待期间切走分类或页面，看不到行内动效时才用提示补上结果。
        else this.killNotice(`已关闭「${app.name}」`, "success");
        this.invalidateVisible();
        if (this.s.selectedKey === key) this.s.selectedKey = null;
      } else {
        fx?.fail("关闭失败");
        this.killNotice(`关闭「${app.name}」失败：${res.error?.trim() || "进程服务未返回原因"}`, "error");
      }
    } catch (error) {
      console.error("[ProcKill] kill failed", error);
      fx?.fail("关闭失败");
      const reason = error instanceof Error ? error.message : typeof error === "string" ? error : "";
      this.killNotice(`关闭「${app.name}」失败：${reason.trim() || "无法连接进程服务，请刷新后重试"}`, "error");
    } finally {
      this.killingId = null;
      this.update();
      this.requestRefresh();
    }
  }

  // 过滤掉处于遮罩期内的、刚被 kill 的进程；顺便清理已过期的遮罩项。
  private maskKilled(list: AppRow[]): AppRow[] {
    if (this.recentlyKilled.size === 0) return list;
    const now = performance.now();
    for (const [key, until] of this.recentlyKilled) {
      if (now >= until) this.recentlyKilled.delete(key);
    }
    if (this.recentlyKilled.size === 0) return list;
    return list.filter((a) => !this.recentlyKilled.has(processSelectionKey(a)));
  }

  private closeReason(app: AppRow): string | undefined {
    if (app.closeBlocked) return app.closeBlocked;
    if (isCriticalProcess(app)) return "受保护的系统关键进程";
    const { query, showPid, showPorts, cat } = this.s;
    if (matchesOnlyHelper(app, query, { showPid, showPorts: portsVisibleOnPage(showPorts, cat) })) {
      return "仅匹配子进程，请清空搜索或搜索父应用后再关闭";
    }
  }

  /** 不弹确认，直接结束。系统应用与普通应用一致，仅拒绝关键进程和无法关闭的快照。 */
  private tryKill(app: AppRow | null): void {
    if (!app || this.killingId || this.locating) return;
    const reason = this.closeReason(app);
    if (reason) {
      const ref = this.rows.get(app.id);
      if (ref) denyKillFx(this.killFxTarget(ref), "不可关闭");
      this.killNotice(`无法关闭「${app.name}」：${reason}`, "error");
      return;
    }
    void this.doKill(app);
  }

  private toggleExpand(app: AppRow | null): void {
    if (!app || !app.helpers.length) return;
    this.setExpanded(app, !this.s.expanded.has(app.id));
  }

  private setExpanded(app: AppRow | null, open: boolean): void {
    if (!app) return;
    const expanded = this.s.expanded;
    if (open) {
      if (!app.helpers.length || expanded.has(app.id)) return;
      expanded.add(app.id);
      this.pendingExpandScrollId = app.id;
      this.update();
      return;
    }
    if (!expanded.has(app.id)) return;
    expanded.delete(app.id);
    if (this.pendingExpandScrollId === app.id) this.pendingExpandScrollId = null;
    this.update();
    const ref = this.rows.get(app.id);
    if (ref) {
      const rRect = ref.row.getBoundingClientRect();
      const cRect = this.scroll.getBoundingClientRect();
      if (rRect.top < cRect.top) {
        this.scroll.scrollTop += rRect.top - cRect.top;
      }
    }
  }

  private layoutKeyFor(cat: CategoryId): string {
    const lay = layoutForCat(cat);
    return `${lay.gridTemplate}|${lay.nameHdr}|${lay.metrics.join(",")}`;
  }

  private rebuildListHeader(): void {
    const lay = layoutForCat(this.s.cat);
    this.activeLayoutKey = this.layoutKeyFor(this.s.cat);
    this.headGrid.title = this.s.cat === "net" ? "网络速率约每 5 秒更新" : "";
    this.headGrid.style.gridTemplateColumns = lay.gridTemplate;
    this.headGrid.replaceChildren();
    this.headGrid.appendChild(h("span"));
    this.headGrid.appendChild(h("span", { className: "t-label", text: lay.nameHdr }));
    for (const m of lay.metrics) {
      if (m === "cpu" || m === "mem" || m === "gpu" || m === "download" || m === "upload") {
        this.headGrid.appendChild(this.sortHdr(metricHdrLabel(m), m));
      } else {
        const align = m === "path" ? "left" : "right";
        this.headGrid.appendChild(h("span", {
          className: "t-label",
          style: { textAlign: align },
          text: metricHdrLabel(m),
        }));
      }
    }
  }

  private refreshGridLayout(): void {
    const nextKey = this.layoutKeyFor(this.s.cat);
    this.headGrid.title = this.s.cat === "net" ? "网络速率约每 5 秒更新" : "";
    if (nextKey === this.activeLayoutKey) return;
    this.rebuildListHeader();
  }

  private rememberSelectionIndex(): void {
    const index = this.selectedIndex(this.visible);
    if (index >= 0) this.selectionFallbackIndex = index;
  }

  private setQuery(query: string): void {
    this.locatedKey = undefined;
    this.locating = undefined;
    this.safeCaretNav = false;
    this.selectionFallbackIndex = 0;
    if (this.scroll) dropLeavingRows(this.scroll);
    // 搜索结果变化后默认选中第一条，避免沿用仍然命中的旧选中项。
    this.s.selectedKey = null;
    this.s.query = restoreQuery(query);
    this.invalidateVisible();
    this.bridge.setPref(QUERY_PREF_KEY, this.s.query);
  }

  // 新数据还在采集时，先用上一次采集的结果把列表画出来，不显示空白的加载态。
  // 「界面」用上次全量快照 + 上次可见窗口 PID 先画；「网络」依赖实时流量采样，保持现状。
  private primeFromCache(): void {
    const cat = this.s.cat;
    if (cat === "net" || cat === "gpu") return;
    let cached: AppRow[] | null | undefined;
    if (cat === "gui") {
      const all = this.bridge.getCachedProcesses?.("all");
      const guiSnap = this.bridge.getCachedGuiSnapshot?.();
      cached = all && guiSnap ? rowsForGuiSnapshot(all, guiSnap) : this.bridge.getCachedProcesses?.("gui");
    } else {
      cached = this.bridge.getCachedProcesses?.(cat);
    }
    if (!cached || !cached.length) return;
    this.s.list = this.maskKilled(cached);
    this.invalidateVisible();
    this.s.loading = false;
  }

  // 图标是后台取的，取到后只把图标补到现有的行上，不重新采集。
  private applyReadyIcons(entries: [string, string][]): void {
    const icons = new Map(entries);
    let changed = false;
    const list = this.s.list.map(row => {
      const url = row.iconKey && icons.get(row.iconKey);
      if (!url || row.iconUrl === url) return row;
      changed = true;
      const updated = { ...row, iconUrl: url };
      const ref = this.rows.get(row.id);
      if (ref && ref.app === row) {
        this.renderIcon(ref, updated);
        ref.app = updated;
      }
      return updated;
    });
    if (changed) {
      this.s.list = list;
      this.invalidateVisible();
    }
  }

  private renderIcon(ref: RowRefs, app: AppRow): void {
    ref.renderedIcon = app.iconUrl;
    ref.iconHolder.replaceChildren(appIcon(app, 18, 5));
  }

  private setCat(cat: CategoryId): void {
    this.safeCaretNav = false;
    if (cat === this.s.cat || !this.categories.some((category) => category.id === cat)) return;
    this.locating = undefined;
    this.locatedKey = undefined;
    this.applyCategory(cat);
    this.primeFromCache();
    this.update();
    this.requestCategoryRefresh();
  }

  private applyCategory(cat: CategoryId): void {
    // 在改 DOM 前归零滚动位置，避免 update() 后写入 scrollTop 触发同步强制回流。
    if (this.scroll && this.scroll.scrollTop !== 0) this.scroll.scrollTop = 0;
    if (this.scroll) dropLeavingRows(this.scroll);
    this.s.cat = cat;
    this.applySortForCategory(cat);
    this.bridge.setPref(CATEGORY_PREF_KEY, cat);
    this.refreshGridLayout();
    this.s.selectedKey = null;
    this.selectionFallbackIndex = 0;
    this.s.loading = true;
    this.s.loadError = null;
    // 切换分类时保留可复用的行 DOM，定位路径只填入刚核实的列表。
    this.s.list = [];
    this.invalidateVisible();
    this.s.networkUsage.clear();
    this.s.gpuUsage.clear();
  }

  private cycleCategory(direction: 1 | -1): void {
    if (this.categories.length === 0) return;
    const index = this.categories.findIndex((category) => category.id === this.s.cat);
    const next = cycleCategoryIndex(index, direction, this.categories.length);
    this.setCat(this.categories[next].id);
    this.safeCaretNav = false;
    this.scroll?.focus({ preventScroll: true });
  }

  // 设置搜索词（uTools 带词进入 / 子输入框驱动）。
  private setSearch(query: string, focus: boolean): void {
    this.setQuery(query);
    this.update();
    if (focus && !this.isUtools) window.setTimeout(() => this.searchInput?.focus(), 0);
  }

  private killNoticeTimer?: number;

  /** 行内动效的读屏播报，不显示在界面上。 */
  private announce(message: string): void {
    this.liveEl.textContent = message;
  }

  private hideKillNotice(): void {
    window.clearTimeout(this.killNoticeTimer);
    const notice = document.getElementById("pk-kill-notice");
    if (notice) notice.hidden = true;
  }

  private killNotice(message: string, state: "success" | "error" | "restart", parent?: RestartParent): void {
    let notice = document.getElementById("pk-kill-notice");
    if (!notice) {
      notice = h("div", { attrs: { id: "pk-kill-notice", role: "status", "aria-atomic": "true" } });
      this.win.appendChild(notice);
    }
    window.clearTimeout(this.killNoticeTimer);
    notice.dataset.state = state;
    notice.textContent = message;
    notice.hidden = false;
    if (parent?.id && parent.snapshotToken) {
      const button = h("button", { attrs: { type: "button" }, text: "定位父应用",
        on: { click: () => {
          if (!this.canRefresh || this.killingId || this.locating || notice.hidden || !notice.contains(button)) return;
          this.stopPolling();
          this.locating = parent;
          if (!this.refreshInFlight) void this.load();
        } },
      });
      notice.appendChild(button);
    }
    this.killNoticeTimer = window.setTimeout(() => { notice.hidden = true; }, state === "restart" ? 12000 : state === "error" ? 6000 : 2600);
  }

  private toast(msg: string): void {
    let t = document.getElementById("pk-toast");
    if (!t) {
      t = h("div", { attrs: { id: "pk-toast" }, style: {
        position: "absolute", bottom: "52px", left: "50%", transform: "translateX(-50%)",
        background: "var(--bg-elev)", border: "1px solid var(--border-2)",
        color: "var(--fg-1)", font: "var(--t-sm)", padding: "8px 14px",
        borderRadius: "8px", boxShadow: "var(--shadow-pop)", zIndex: "60",
        maxWidth: "60%", textAlign: "center", transition: "opacity .25s",
      } });
      this.win.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = "1";
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = null;
      t.style.opacity = "0";
    }, 2600);
  }

  // ---------- 键盘 ----------
  private setPage(page: "list" | "settings" | "feedback"): void {
    if (this.s.page === page) return;
    this.closeCatMenu();
    this.safeCaretNav = false;
    if (this.s.page === "settings") this.settingsPage.closePreview();
    this.s.page = page;
    this.update();
    this.requestRefresh();
    if (page === "settings") this.settingsPage.back.focus();
    else if (page === "feedback") this.feedbackPage.back.focus();
    else this.scroll.focus({ preventScroll: true });
  }

  private setDisplayPref(key: DisplayPrefKey, value: boolean): void {
    this.s[key] = value;
    this.invalidateVisible();
    this.bridge.setPref(key === "showPid" ? SHOW_PID_PREF_KEY : SHOW_PORTS_PREF_KEY, persistBool(value));
    this.settingsPage.sync({ showPid: this.s.showPid, showPorts: this.s.showPorts });
    this.update();
  }

  private blurPluginChrome(): void {
    const ae = document.activeElement;
    if (!(ae instanceof HTMLElement)) return;
    if (ae === document.body || ae === this.searchInput) return;
    ae.blur();
  }

  private lastHostEnter = -Infinity;

  private handleEnter(event?: KeyboardEvent): void {
    // 同一按键可能同时经宿主回调、转发 keydown 和旧命令到达，甚至在关闭完成后才到。
    if (this.isUtools) {
      const now = performance.now();
      // 部分宿主回调不带 repeat 标志，覆盖长按首次重复前的等待时间。
      const interval = typeof event?.repeat === "boolean" ? 120 : 650;
      const duplicate = now - this.lastHostEnter < interval;
      this.lastHostEnter = now;
      if (duplicate) return;
    }
    const focused = document.activeElement;
    if (document.hasFocus() && focused !== this.searchInput && focused?.closest(INTERACTIVE_SELECTOR)) return;
    if (this.locating || this.locatedKey !== undefined) return;
    if (!this.canRefresh || this.s.loading || this.s.loadError || this.safeCaretNav ||
        this.cancelTabDrag || (this.catMenuEl && !this.catMenuEl.hidden)) return;
    if (event && (event.repeat || event.isComposing || event.keyCode === 229 ||
        event.altKey || event.shiftKey || event.ctrlKey || event.metaKey)) return;
    this.tryKill(this.selApp);
  }

  private installKeys(): void {
    window.addEventListener("keydown", (e) => {
      const key = normalizeListKey(e.key);
      const hostForwarded = this.isUtools && !document.hasFocus();
      const composing = e.isComposing || e.keyCode === 229;
      const target = e.target instanceof HTMLElement ? e.target : null;
      const interactive = target?.closest(INTERACTIVE_SELECTOR);
      if (this.s.page === "list" && key === "Enter") {
        if (!shouldTriggerKill(key, target === this.searchInput ? "search" : interactive ? "interactive" : "list")) {
          if (target === this.closeHint && (e.repeat || composing || e.altKey || e.shiftKey || e.ctrlKey || e.metaKey)) e.preventDefault();
          if (this.isUtools) this.lastHostEnter = performance.now();
          return;
        }
        if (!composing) e.preventDefault();
        this.handleEnter(e);
        return;
      }
      if (composing) return;
      const mod = isModKey(e);
      const s = this.s;
      if (this.cancelTabDrag && key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.cancelTabDrag();
        return;
      }
      if (this.catMenuEl && !this.catMenuEl.hidden && key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closeCatMenu();
        return;
      }
      if (s.page === "settings" || s.page === "feedback") {
        if (e.key === "Escape") {
          e.preventDefault();
          if (s.page === "settings" && this.settingsPage.closePreview()) return;
          this.setPage("list");
        }
        return;
      }
      // Tab / Shift+Tab：循环切换可见分组（全局接管，含搜索框与分类按钮焦点）。
      if (e.key === "Tab") {
        e.preventDefault();
        this.cycleCategory(e.shiftKey ? -1 : 1);
        return;
      }
      // 有文字时保留光标移动，空查询时左右键展开或收起。
      const hostSearchList = this.isUtools && isHostSearchListKey(e.key);
      const plainKey = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
      if (target === this.searchInput) {
        const action = searchInputKeyAction(e.key, this.searchInput.value.length === 0);
        if (action === "clear") {
          e.preventDefault();
          this.setQuery("");
          this.update();
          return;
        }
        if (action === "native") return;
      } else if (target && interactive) {
        const isListControl = !!target.closest(".pk-list-head button, [data-row-action='expand']");
        const allowNav = plainKey && (key === "ArrowUp" || key === "ArrowDown") && (hostSearchList || isListControl);
        const allowHostExpand = this.isUtools && isHostExpandListKey(key) && !target.closest(hostForwarded ? "input, textarea, select, [contenteditable]:not([contenteditable='false'])" : "input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='tab']");
        const allowExpand = plainKey && ((isListControl && isHostExpandListKey(key)) || allowHostExpand);
        if (!allowNav && !allowExpand) return;
      }
      // ⌘/Ctrl + 1–5 切换固定分类。
      if (mod && e.key >= "1" && e.key <= String(this.categories.length)) {
        e.preventDefault();
        const c = this.categories[+e.key - 1];
        if (c) {
          this.setCat(c.id);
          this.safeCaretNav = false;
          this.scroll?.focus({ preventScroll: true });
        }
        return;
      }
      // ⌘F / Ctrl+F / "/" 搜索
      if ((mod && e.key.toLowerCase() === "f") || e.key === "/") {
        e.preventDefault();
        // uTools 环境：内嵌搜索栏已隐藏、搜索由宿主子输入框接管，
        // 故把焦点交还给 uTools 子输入框（subInputSelect = 聚焦并选中已有内容）。
        if (this.isUtools) {
          this.blurPluginChrome();
          const u = (window as any).utools;
          if (typeof u?.subInputSelect === "function") u.subInputSelect();
          else if (typeof u?.subInputFocus === "function") u.subInputFocus();
          return;
        }
        this.setSearch(s.query, true);
        return;
      }
      if (key === "ArrowDown") {
        e.preventDefault();
        this.moveSel(1);
      } else if (key === "ArrowUp") {
        e.preventDefault();
        this.moveSel(-1);
      } else if ((key === "ArrowRight" || key === "ArrowLeft") && plainKey) {
        e.preventDefault();
        e.stopPropagation();
        this.setExpanded(this.selApp, key === "ArrowRight");
      } else if (e.key === "r" && mod) {
        e.preventDefault();
        if (!this.refreshInFlight) this.requestRefresh();
      } else if (e.key === "Escape") {
        if (s.query || document.activeElement === this.searchInput) {
          this.setQuery(""); this.searchInput?.blur();
          this.update();
        }
      } else if (mod && e.key === ",") {
        e.preventDefault();
        this.setPage("settings");
      }
    }, true);
  }

  // uTools 工具栈钩子：带词进入 / 顶部子输入框驱动搜索。
  private installUtoolsHooks(): void {
    const w = window as any;
    // 进入插件：先按 uTools 当前主题校准（auto 模式），再带词进入。
    w.__prockillEnter = (keyword: string) => {
      this.safeCaretNav = false;
      this.syncAutoTheme();
      this.blurPluginChrome();
      this.trackOpen();
      this.setSearch(typeof keyword === "string" ? keyword : "", true);
      this.requestRefresh();
    };
    w.__prockillIconsReady = (entries: [string, string][]) => this.applyReadyIcons(entries);
    w.__prockillOut = () => {
      this.lastHostEnter = -Infinity;
      this.stopPolling();
      void flush(true);
    };
    // uTools 顶部子输入框实时驱动过滤（text 可能为空 → 清空过滤）。
    w.__prockillSubInput = (text: string) => {
      this.safeCaretNav = false;
      const q = typeof text === "string" ? text : "";
      if (this.locatedKey !== undefined && q === this.s.query) return;
      this.blurPluginChrome();
      this.setQuery(q);
      this.update();
    };
    w.__prockillTryKill = (event?: KeyboardEvent) => this.handleEnter(event);
    w.__prockillMoveSel = (delta: number) => {
      this.moveSel(delta < 0 ? -1 : 1);
    };
    // 宿主子输入框回车关闭选中项；上下键移动选中；到达边缘转发的左右键展开/收起。
    w.__prockillHostKey = (key: string, event?: KeyboardEvent) => {
      const canExpand = isHostExpandListKey(key);
      if (!isHostSearchListKey(key) && !canExpand) return;
      if (this.s.page !== "list") return;
      const normalized = normalizeListKey(key);
      if (normalized === "Enter") {
        this.handleEnter(event);
      } else if (normalized === "ArrowUp") this.moveSel(-1);
      else if (normalized === "ArrowDown") this.moveSel(1);
      else if (canExpand && normalized === "ArrowRight") this.setExpanded(this.selApp, true);
      else if (canExpand && normalized === "ArrowLeft") this.setExpanded(this.selApp, false);
    };
  }

  private moveSel(direction: -1 | 1): void {
    if (this.s.page !== "list") return;
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const fromCatTab = !!activeEl?.closest(".pk-cat-tab");
    const fromNonListControl =
      fromCatTab ||
      activeEl === this.searchInput ||
      !!activeEl?.closest(".pk-list-head button");
    const fromCaret =
      !!activeEl?.closest("[data-row-action='expand']") ||
      (this.safeCaretNav && !fromNonListControl);
    const v = this.visible;
    const current = this.selectedIndex(v);
    const next = moveSelection(current, direction, v.length);
    if (next < 0) return;
    const app = v[next];
    const nextRef = this.rows.get(app.id);
    // 长按时逐步同步选择和结束目标，只更新涉及的两行。列表内容由刷新路径维护。
    if (next !== current) {
      this.locating = undefined;
      this.locatedKey = undefined;
      this.s.selectedKey = processSelectionKey(app);
      this.selectionFallbackIndex = next;
      const prevRef = current >= 0 ? this.rows.get(v[current].id) : undefined;
      if (prevRef) this.applyRowSelection(prevRef, false);
      if (nextRef) this.applyRowSelection(nextRef, true);
      this.updateCloseHint(app);
      this.updateActiveDescendant(app);
    }
    if (nextRef) this.scrollToSelection(nextRef.row, direction);
    if (fromCatTab) {
      this.safeCaretNav = false;
      this.scroll?.focus({ preventScroll: true });
    } else if (fromCaret && next !== current) {
      if (nextRef && !nextRef.caret.disabled) {
        this.safeCaretNav = false;
        nextRef.caret.focus({ preventScroll: true });
      } else {
        this.safeCaretNav = true;
        this.scroll?.focus({ preventScroll: true });
      }
    } else if (!fromCaret) {
      this.safeCaretNav = false;
    }
  }

  // ============================================================
  //  骨架挂载（只跑一次）
  // ============================================================
  private mount(): void {
    this.win = h("div", {
      className: "win",
      attrs: { "data-theme": this.s.theme },
    });

    this.win.appendChild(this.buildHeader());
    this.win.appendChild(this.buildMain());
    this.liveEl = h("div", { className: "pk-sr-only", attrs: { role: "status" } });
    this.win.appendChild(this.liveEl);
    this.settingsPage = buildSettingsPage(
      { showPid: this.s.showPid, showPorts: this.s.showPorts },
      () => this.setPage("list"),
      (key, value) => this.setDisplayPref(key, value),
    );
    this.win.appendChild(this.settingsPage.root);
    this.feedbackPage = buildFeedbackPage(() => this.setPage("list"), () => this.toast("已收到"));
    this.win.appendChild(this.feedbackPage.root);

    this.root.appendChild(this.win);
  }

  private buildHeader(): HTMLElement {
    const s = this.s;
    const enterLabel = this.bridge.runtimePlatform === "mac" ? "↩" : "Enter";
    this.settingsBtn = h("button", {
      className: "pk-settings-btn",
      attrs: { type: "button", "aria-label": "打开设置", title: "设置" },
      on: { click: () => this.setPage("settings") },
      children: [icon("settings", 15, { color: "var(--fg-2)" } as any)],
    }) as HTMLButtonElement;
    this.closeHintKbd = kbd(enterLabel);
    this.closeHintText = document.createTextNode("关闭应用");
    this.closeHint = h("button", {
      className: "pk-close-hint",
      attrs: { type: "button", "aria-label": "立即结束当前选中应用", title: "立即结束当前选中应用" },
      style: {
        color: "var(--fg-2)", whiteSpace: "nowrap", marginLeft: "auto", height: "30px",
        display: "inline-flex", alignItems: "center", gap: "6px", padding: "0 8px",
        border: "1px solid transparent", borderRadius: "7px", background: "transparent", cursor: "pointer",
      },
      on: { click: () => this.tryKill(this.selApp) },
      children: [this.closeHintKbd, this.closeHintText],
    }) as HTMLButtonElement;
    this.searchInput = h("input", {
      attrs: { placeholder: "搜索名称、PID…", "aria-label": "过滤进程" },
      style: {
        width: "150px", minWidth: "0", background: "transparent", border: "none", outline: "none",
        color: "var(--fg-1)", font: "var(--t-sm)",
      },
      on: { input: (e) => { this.setQuery((e.target as HTMLInputElement).value); this.update(); } },
    }) as HTMLInputElement;
    this.searchBar = h("div", {
      className: "pk-toolbar-search",
      attrs: { role: "search" },
      style: {
        width: "190px", height: "28px", flex: "none", display: "flex", alignItems: "center",
        gap: "7px", padding: "0 9px", borderRadius: "7px", background: "var(--bg-panel)",
        border: "1px solid var(--border-1)",
      },
      children: [icon("search", 13, { color: "var(--fg-3)" } as any), this.searchInput],
    });
    const tabs = h("div", {
      className: "pk-cat-tabs",
      attrs: { role: "tablist", "aria-label": "进程分类" },
      style: { display: "flex", alignItems: "center", gap: "2px", minWidth: "0", overflowX: "auto", overflowY: "hidden" },
      on: {
        contextmenu: (e: MouseEvent) => {
          e.preventDefault();
          this.cancelTabDrag?.();
          this.openCatMenu(e.clientX, e.clientY);
        },
      },
    });
    this.tabsEl = tabs;
    for (const c of this.supportedCategories) {
      const label = h("span", { style: { font: "var(--t-sm)", color: "var(--fg-2)", whiteSpace: "nowrap" }, text: c.label });
      const key = h("span", { style: { display: "none" } });
      const btn = h("button", {
        className: "pk-cat-tab",
        attrs: {
          role: "tab",
          "aria-selected": c.id === s.cat ? "true" : "false",
          tabindex: c.id === s.cat ? "0" : "-1",
          ...(c.id === s.cat ? { "data-active": "" } : {}),
        },
        style: {
          display: "inline-flex", alignItems: "center", height: "26px", padding: "0 9px",
          borderRadius: "7px", border: "1px solid transparent", cursor: "pointer",
          textAlign: "left", background: "transparent", flex: "none", touchAction: "none",
        },
        on: {
          keydown: (event) => this.onCategoryKeydown(event as KeyboardEvent, c.id),
        },
        children: [label],
      });
      this.setupCategoryDrag(tabs, btn, c.id);
      this.categoryBtns[c.id] = { btn, label, key };
      tabs.appendChild(btn);
    }
    this.syncVisibleCategories();
    this.listToolbar = h("header", {
      className: `pk-toolbar${this.usesEmbeddedSearch ? " pk-toolbar--dev" : ""}`,
      style: {
        height: "42px", flex: "none", display: "flex", alignItems: "center", gap: "8px",
        padding: "0 10px", background: "var(--bg-sidebar)",
      },
      children: [tabs, this.closeHint, ...(this.usesEmbeddedSearch ? [this.searchBar] : []), mountFeedback(() => this.setPage("feedback")), this.settingsBtn],
    });
    return this.listToolbar;
  }

  /** 用指针事件支持分类标签横向拖动换位（>5px 判定拖动，松手落盘，Esc/取消回滚）。 */
  private setupCategoryDrag(tabs: HTMLElement, btn: HTMLElement, id: CategoryId): void {
    let activePointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let dragging = false;
    let suppressNextClick = false;
    let originalCategories: Category[] = [];

    const syncKeys = () => {
      this.categories = this.categories.map((cat, idx) => ({ ...cat, key: String(idx + 1) }));
    };

    const restoreOrder = () => {
      this.categories = originalCategories.map((cat, idx) => ({ ...cat, key: String(idx + 1) }));
      for (const cat of this.categories) tabs.appendChild(this.categoryBtns[cat.id].btn);
      this.updateTabs();
    };

    const onMove = (e: PointerEvent) => {
      if (activePointerId !== e.pointerId) return;
      if (!dragging) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) <= 5) return;
        dragging = true;
        btn.style.opacity = "0.65";
        btn.style.cursor = "grabbing";
        tabs.style.cursor = "grabbing";
        btn.setAttribute("data-dragging", "");
        this.cancelTabDrag = () => {
          suppressNextClick = true;
          window.setTimeout(() => { suppressNextClick = false; }, 0);
          endDrag(false);
        };
      }
      let idx = this.categories.findIndex((cat) => cat.id === id);
      while (idx > 0) {
        const leftCat = this.categories[idx - 1];
        const leftBtn = this.categoryBtns[leftCat.id].btn;
        const leftRect = leftBtn.getBoundingClientRect();
        if (e.clientX >= leftRect.left + leftRect.width / 2) break;
        // 移动相邻节点而非被拖按钮自身，避免 Chromium 释放 pointer capture
        tabs.insertBefore(leftBtn, btn.nextSibling);
        this.categories[idx - 1] = this.categories[idx];
        this.categories[idx] = leftCat;
        idx -= 1;
      }
      while (idx >= 0 && idx < this.categories.length - 1) {
        const rightCat = this.categories[idx + 1];
        const rightBtn = this.categoryBtns[rightCat.id].btn;
        const rightRect = rightBtn.getBoundingClientRect();
        if (e.clientX <= rightRect.left + rightRect.width / 2) break;
        tabs.insertBefore(rightBtn, btn);
        this.categories[idx + 1] = this.categories[idx];
        this.categories[idx] = rightCat;
        idx += 1;
      }
    };

    const onFinish = (save: boolean) => (e: PointerEvent) => {
      if (activePointerId !== e.pointerId) return;
      if (dragging) {
        suppressNextClick = true;
        window.setTimeout(() => { suppressNextClick = false; }, 0);
      }
      endDrag(save);
    };
    const onUp = onFinish(true);
    const onCancel = onFinish(false);

    const endDrag = (save: boolean) => {
      const wasDragging = dragging;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (activePointerId !== null) {
        try {
          if (btn.hasPointerCapture(activePointerId)) btn.releasePointerCapture(activePointerId);
        } catch { /* ignore */ }
      }
      activePointerId = null;
      dragging = false;
      this.cancelTabDrag = null;
      btn.style.opacity = "";
      btn.style.cursor = "pointer";
      tabs.style.cursor = "";
      btn.removeAttribute("data-dragging");
      if (wasDragging) {
        if (save) {
          syncKeys();
          this.categoryOrder = mergeVisibleCategoryOrder(
            this.categoryOrder,
            this.categories.map((cat) => cat.id),
          );
          this.supportedCategories = applyCategoryOrder(this.supportedCategories, this.categoryOrder);
          this.bridge.setPref(CATEGORY_ORDER_PREF_KEY, JSON.stringify(this.categoryOrder));
          this.updateTabs();
        } else {
          restoreOrder();
        }
      }
    };

    btn.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0 || this.categories.length <= 1 || this.cancelTabDrag) return;
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      dragging = false;
      originalCategories = [...this.categories];
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    btn.addEventListener("click", (e: MouseEvent) => {
      if (suppressNextClick) {
        suppressNextClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      this.setCat(id);
      this.safeCaretNav = false;
    });
  }

  private syncVisibleCategories(): void {
    const orderedSupported = applyCategoryOrder(this.supportedCategories, this.categoryOrder);
    this.supportedCategories = orderedSupported;
    const visible = applyCategoryOrder(
      orderedSupported.filter((c) => c.id === "all" || !this.hiddenCategories.has(c.id)),
      this.categoryOrder,
    );
    this.categories = visible;
    if (!this.tabsEl) return;
    const visibleSet = new Set(visible.map((c) => c.id));
    for (const cat of orderedSupported) {
      const ref = this.categoryBtns[cat.id];
      if (!ref) continue;
      ref.btn.style.display = visibleSet.has(cat.id) ? "inline-flex" : "none";
    }
    for (const cat of visible) {
      const ref = this.categoryBtns[cat.id];
      if (ref) this.tabsEl.appendChild(ref.btn);
    }
    this.updateTabs();
  }

  private ensureCatMenu(): HTMLElement {
    if (this.catMenuEl) return this.catMenuEl;
    const menu = h("div", {
      className: "pk-cat-menu",
      attrs: { role: "menu", "aria-label": "显示或隐藏栏目", hidden: "" },
      on: {
        contextmenu: (e: MouseEvent) => e.preventDefault(),
      },
    });
    window.addEventListener("pointerdown", (e: PointerEvent) => {
      if (menu.hidden) return;
      const target = e.target as Node | null;
      if (target && menu.contains(target)) return;
      this.closeCatMenu();
    }, true);
    window.addEventListener("blur", () => this.closeCatMenu());
    this.win.appendChild(menu);
    this.catMenuEl = menu;
    return menu;
  }

  private renderCatMenu(): void {
    const menu = this.ensureCatMenu();
    const ordered = applyCategoryOrder(this.supportedCategories, this.categoryOrder);
    const items = ordered.map((cat) => {
      const locked = cat.id === "all";
      const checked = locked || !this.hiddenCategories.has(cat.id);
      const checkSlot = h("span", {
        className: "pk-cat-menu-check",
        children: checked ? [icon("check", 13)] : [],
      });
      return h("button", {
        className: "pk-cat-menu-item",
        attrs: {
          type: "button",
          role: "menuitemcheckbox",
          "aria-checked": checked ? "true" : "false",
          ...(locked ? { disabled: "" } : {}),
        },
        children: [checkSlot, h("span", { text: cat.label })],
        on: {
          click: (e: MouseEvent) => {
            e.stopPropagation();
            if (!locked) this.toggleCategoryVisibility(cat.id);
          },
        },
      });
    });
    menu.replaceChildren(...items);
  }

  private openCatMenu(clientX: number, clientY: number): void {
    const menu = this.ensureCatMenu();
    this.renderCatMenu();
    menu.hidden = false;
    const rect = menu.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  private closeCatMenu(): void {
    if (this.catMenuEl && !this.catMenuEl.hidden) {
      this.catMenuEl.hidden = true;
    }
  }

  private toggleCategoryVisibility(id: CategoryId): void {
    if (id === "all") return;
    if (this.hiddenCategories.has(id)) this.hiddenCategories.delete(id);
    else this.hiddenCategories.add(id);
    this.bridge.setPref(
      CATEGORY_HIDDEN_PREF_KEY,
      serializeHiddenCategories([...this.hiddenCategories]),
    );
    this.syncVisibleCategories();
    this.renderCatMenu();
    if (!this.categories.some((c) => c.id === this.s.cat)) {
      this.setCat(this.categories[0]?.id ?? "all");
    }
  }

  private buildMain(): HTMLElement {
    const s = this.s;
    const main = h("main", {
      className: "pk-list-page",
      style: {
        // minHeight:0 解除 flex item 默认 min-height:auto，
        // 否则内容超高时 .scroll 会被撑开而非内部滚动（uTools Chromium 严格遵守规范，故仅此处复现）。
        flex: "1", minWidth: "0", minHeight: "0", overflow: "hidden",
        display: "flex", flexDirection: "column",
        background: "var(--bg-panel)",
      },
    });

    // 列头（按分类 tab 重建列）
    this.headGrid = h("div", {
      className: "pk-list-head",
      style: {
        display: "grid", gap: "4px", alignItems: "center",
        padding: "0 6px 0 12px", height: "24px", flex: "none",
      },
    });
    main.appendChild(this.headGrid);
    this.rebuildListHeader();

    // 列表滚动区（持久）
    const clearSafeCaretNavOnPointer = (e: Event) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target?.closest("[data-row-action='expand']")) {
        this.safeCaretNav = false;
      }
    };
    this.scroll = h("div", {
      className: "scroll",
      attrs: { id: "pk-scroll", role: "listbox", tabindex: "0", "aria-label": "进程列表，使用上下方向键移动选择，左右方向键展开或收起子进程，Tab 切换分组" },
      style: { flex: "1 1 auto", minHeight: "0", overflowY: "auto" },
      on: {
        pointerdown: clearSafeCaretNavOnPointer,
        mousedown: clearSafeCaretNavOnPointer,
      },
    });
    // 加载骨架（Tab 切换 / 首屏）与文案空态（无数据 / 错误）
    this.skeletonEl = this.buildSkeleton();
    this.emptyEl = h("div", {
      className: "pk-empty",
      attrs: { role: "status" },
      style: { padding: "40px", textAlign: "center", color: "var(--fg-3)", font: "var(--t-sm)", display: "none" },
    });
    this.scroll.appendChild(this.skeletonEl);
    this.scroll.appendChild(this.emptyEl);
    main.appendChild(this.scroll);
    this.listMain = main;
    return main;
  }

  private buildSkeleton(): HTMLElement {
    // 名称条宽度错落，避免假列表像对齐的方块墙。
    const nameWidths = [120, 168, 100, 148, 88, 180, 112, 136];
    const rows = nameWidths.map((w) => h("div", {
      className: "pk-skeleton-row",
      children: [
        h("span", { className: "pk-skeleton-bone pk-skeleton-icon" }),
        h("span", { className: "pk-skeleton-bone pk-skeleton-name", style: { width: `${w}px` } }),
        h("div", { className: "pk-skeleton-metrics", children: [
          h("span", { className: "pk-skeleton-bone pk-skeleton-m" }),
          h("span", { className: "pk-skeleton-bone pk-skeleton-m" }),
          h("span", { className: "pk-skeleton-bone pk-skeleton-m" }),
        ] }),
      ],
    }));
    return h("div", {
      className: "pk-skeleton",
      attrs: {
        "aria-hidden": "true",
        role: "presentation",
      },
      style: { display: "none" },
      children: rows,
    });
  }

  private sortHdr(label: string, key: SortKey): HTMLElement {
    const s = this.s;
    const arrow = icon("chevron-down", 11, {} as any);
    const btn = h("button", {
      attrs: {
        "data-key": key,
        "aria-label": `按${label}排序`,
        "aria-sort": s.sortKey === key ? (s.sortDir === "asc" ? "ascending" : "descending") : "none",
      },
      style: {
        width: "100%", border: "none", background: "transparent", cursor: "pointer", textAlign: "right",
        display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "3px",
        padding: "0", font: "var(--t-label)", textTransform: "uppercase",
        letterSpacing: "0.07em", fontWeight: "600", color: "var(--fg-3)",
      },
      on: { click: () => {
        if (s.sortKey === key) {
          s.sortDir = s.sortDir === "desc" ? "asc" : "desc";
          this.persistSort();
        } else {
          this.setSortKey(key);
        }
        this.update();
      } },
      children: [document.createTextNode(label), arrow],
    });
    (btn as any).__arrow = arrow;
    return btn;
  }

  // ============================================================
  //  增量更新（每帧调用，只改变化的部分）
  // ============================================================
  update(): void {
    const s = this.s;
    this.win.setAttribute("data-category", s.cat);
    this.win.setAttribute("data-page", s.page);
    this.win.setAttribute("data-show-pid", s.showPid ? "1" : "0");
    this.win.setAttribute("data-show-ports", portsVisibleOnPage(s.showPorts, s.cat) ? "1" : "0");
    const onSettings = s.page === "settings";
    const onFeedback = s.page === "feedback";
    this.listToolbar.hidden = onSettings || onFeedback;
    this.listMain.hidden = onSettings || onFeedback;
    this.settingsPage.root.hidden = !onSettings;
    this.feedbackPage.root.hidden = !onFeedback;
    if (onSettings || onFeedback) {
      this.settingsPage.sync({ showPid: s.showPid, showPorts: s.showPorts });
      return;
    }
    const v = this.visible;
    if (!(s.loading && v.length === 0)) {
      if (this.locatedKey && !v.some(row => processSelectionKey(row) === this.locatedKey)) {
        this.locatedKey = null;
      }
      const restored = this.locatedKey === undefined
        ? reconcileSelectionKey(s.selectedKey, v, this.selectionFallbackIndex)
        : this.locatedKey;
      s.selectedKey = restored;
      if (restored) this.rememberSelectionIndex();
    }

    this.updateHeader();
    this.updateTabs();
    this.updateSearchBar();
    this.updateList(v);
  }

  private updateCloseHint(sel: AppRow | null): void {
    const reason = sel && this.closeReason(sel);
    this.closeHint.disabled = !sel || !!this.killingId || !!reason;
    const labelText = reason ? "不可关闭" : "关闭应用";
    this.closeHintKbd.style.display = reason || this.locatedKey !== undefined ? "none" : "inline-grid";
    if (this.closeHintText.textContent !== labelText) this.closeHintText.textContent = labelText;
    const tip = reason || (sel ? `关闭应用「${sel.name}」` : "结束当前选中应用");
    this.closeHint.title = tip;
    this.closeHint.setAttribute("aria-label", tip);
    this.closeHint.style.opacity = this.closeHint.disabled ? "0.45" : "1";
    this.closeHint.style.cursor = this.closeHint.disabled ? "default" : "pointer";
  }

  private updateHeader(): void {
    const s = this.s;
    this.updateCloseHint(this.selApp);
    // 列头高亮 + 箭头（仅可排序的 CPU/内存列）
    for (const hdr of this.headGrid.querySelectorAll("button[data-key]")) {
      const el = hdr as HTMLElement;
      const key = el.getAttribute("data-key") as SortKey;
      const active = s.sortKey === key;
      el.style.color = active ? "var(--fg-1)" : "var(--fg-3)";
      el.setAttribute("aria-sort", active ? (s.sortDir === "asc" ? "ascending" : "descending") : "none");
      el.setAttribute("aria-label", `按${el.textContent?.trim() || "指标"}排序，当前${active ? (s.sortDir === "asc" ? "升序" : "降序") : "未排序"}`);
      const arrow = (el as HTMLElement & { __arrow?: HTMLElement }).__arrow;
      if (arrow) {
        arrow.style.display = active ? "" : "none";
        arrow.style.transform = s.sortDir === "asc" ? "scaleY(-1)" : "none";
      }
    }
  }

  private updateTabs(): void {
    const s = this.s;
    for (const c of this.categories) {
      const ref = this.categoryBtns[c.id];
      const on = c.id === s.cat;
      // 选中态背景 / 描边交给 CSS（.pk-cat-tab[data-active]），这里只清 inline 覆盖。
      ref.btn.style.background = "";
      ref.btn.style.borderColor = "transparent";
      ref.label.style.color = on ? "var(--fg-1)" : "var(--fg-2)";
      ref.label.style.fontWeight = on ? "600" : "";
      ref.btn.setAttribute("aria-selected", on ? "true" : "false");
      ref.btn.setAttribute("tabindex", on ? "0" : "-1");
      if (on) ref.btn.setAttribute("data-active", "");
      else ref.btn.removeAttribute("data-active");
    }
  }

  private onCategoryKeydown(event: KeyboardEvent, id: CategoryId): void {
    const index = this.categories.findIndex((category) => category.id === id);
    if (index < 0) return;
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % this.categories.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + this.categories.length) % this.categories.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = this.categories.length - 1;
    else return;
    event.preventDefault();
    const category = this.categories[next];
    this.setCat(category.id);
    this.safeCaretNav = false;
    window.setTimeout(() => this.categoryBtns[category.id]?.btn.focus(), 0);
  }

  private updateSearchBar(): void {
    const s = this.s;
    // 正式 uTools 只使用宿主 subInput；该紧凑输入框仅存在于浏览器开发 mock。
    // 仅当值不同步时写入，避免打断输入法/光标
    if (this.searchInput.value !== s.query) this.searchInput.value = s.query;
  }

  private scrollToSelection(row: HTMLElement, direction: -1 | 1): void {
    const cont = this.scroll;
    const rect = row.getBoundingClientRect();
    const scrollTop = cont.scrollTop;
    const target = centeredSelectionScroll({
      scrollTop,
      clientHeight: cont.clientHeight,
      scrollHeight: cont.scrollHeight,
      rowTop: rect.top - cont.getBoundingClientRect().top + scrollTop,
      rowHeight: rect.height,
      direction,
    });
    if (target !== scrollTop) cont.scrollTop = target;
  }

  private updateActiveDescendant(selected: AppRow | null): void {
    if (selected) this.scroll.setAttribute("aria-activedescendant", `pk-row-${this.domId(selected.id)}`);
    else this.scroll.removeAttribute("aria-activedescendant");
  }

  // 列表增量 diff：复用/新增/移除/重排，只动必要节点。
  private updateList(v: AppRow[]): void {
    const s = this.s;
    const focusSnapshot = this.captureRowFocus();
    const selected = this.selApp;
    this.updateActiveDescendant(selected);

    // 加载中且无数据：骨架屏，不用「加载中」文案
    if (s.loading && v.length === 0) {
      this.pendingExpandScrollId = null;
      this.showSkeleton();
      this.clearAllRows();
      this.restoreRowFocus(focusSnapshot, v);
      return;
    }
    if (s.loadError && v.length === 0) {
      this.pendingExpandScrollId = null;
      this.showEmpty(s.loadError);
      this.clearAllRows();
      this.restoreRowFocus(focusSnapshot, v);
      return;
    }
    if (v.length === 0) {
      this.pendingExpandScrollId = null;
      this.showEmpty(s.query ? "没有匹配的进程" : "没有进程");
      this.clearAllRows();
      this.restoreRowFocus(focusSnapshot, v);
      return;
    }
    this.hideListPlaceholders();

    const q = searchHighlightQuery(s.query.trim().toLowerCase());
    const showPorts = portsVisibleOnPage(s.showPorts, s.cat);
    const { metrics } = layoutForCat(s.cat);
    const layoutKey = this.layoutKeyFor(s.cat);
    const wantIds = new Set(v.map((a) => a.id));

    // 1) 移除当前分类不需要的行，并暂存进 rowCache 供切回时复用（保留已解码图标与节点骨架）
    for (const [id, ref] of this.rows) {
      if (!wantIds.has(id)) {
        ref.wrap.remove();
        this.rows.delete(id);
        this.stashRow(id, ref);
      }
    }

    // 2) 复用/新建并更新内容，连续错位或新挂入的行合批插入，减少 DOM 改动次数
    let cursor: ChildNode | null = this.scroll.firstChild;
    let frag: DocumentFragment | null = null;
    for (const a of v) {
      let ref = this.rows.get(a.id);
      if (!ref) {
        ref = this.takeCachedRow(a.id) ?? this.buildRow(a);
        this.rows.set(a.id, ref);
      }
      this.updateRow(ref, a, q, showPorts, selected === a, metrics, layoutKey);

      // 离场残影留在原位播放，不参与排序。
      while (isLeavingRow(cursor)) cursor = cursor!.nextSibling;
      if (ref.wrap === cursor) {
        if (frag) {
          this.scroll.insertBefore(frag, cursor);
          frag = null;
        }
        cursor = cursor.nextSibling;
      } else {
        if (!frag) frag = document.createDocumentFragment();
        frag.appendChild(ref.wrap);
      }
    }
    if (frag) this.scroll.insertBefore(frag, cursor);

    this.restoreRowFocus(focusSnapshot, v);

    // 展开子进程后若组底溢出视口底部，温和滚入视野且保证父行不被滚出顶部。
    const expandId = this.pendingExpandScrollId;
    this.pendingExpandScrollId = null;
    if (expandId) {
      const ref = this.rows.get(expandId);
      if (ref) {
        const wrapRect = ref.wrap.getBoundingClientRect();
        const cRect = this.scroll.getBoundingClientRect();
        if (wrapRect.bottom > cRect.bottom) {
          const overflow = wrapRect.bottom - cRect.bottom + 8;
          const maxScroll = Math.max(0, wrapRect.top - cRect.top);
          this.scroll.scrollTop += Math.min(overflow, maxScroll);
        }
      }
    }
  }

  private showSkeleton(): void {
    this.emptyEl.style.display = "none";
    this.emptyEl.textContent = "";
    this.skeletonEl.style.display = "";
    this.scroll.setAttribute("aria-busy", "true");
  }

  private showEmpty(msg: string): void {
    this.skeletonEl.style.display = "none";
    this.scroll.removeAttribute("aria-busy");
    setText(this.emptyEl, msg);
    this.emptyEl.style.display = "";
  }

  private hideListPlaceholders(): void {
    this.skeletonEl.style.display = "none";
    this.emptyEl.style.display = "none";
    this.emptyEl.textContent = "";
    this.scroll.removeAttribute("aria-busy");
  }

  private stashRow(id: string, ref: RowRefs): void {
    this.rowCache.delete(id);
    this.rowCache.set(id, ref);
    while (this.rowCache.size > ProcKillApp.ROW_CACHE_LIMIT) {
      const oldest = this.rowCache.keys().next().value;
      if (oldest === undefined) break;
      this.rowCache.delete(oldest);
    }
  }

  private takeCachedRow(id: string): RowRefs | undefined {
    const ref = this.rowCache.get(id);
    if (ref) this.rowCache.delete(id);
    return ref;
  }

  private clearAllRows(): void {
    for (const [id, ref] of this.rows) {
      ref.wrap.remove();
      this.stashRow(id, ref);
    }
    this.rows.clear();
  }

  private domId(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]/g, "-");
  }

  private captureRowFocus(): RowFocusSnapshot | null {
    const active = document.activeElement as HTMLElement | null;
    const actionEl = active?.closest<HTMLElement>("[data-row-action]");
    const row = actionEl?.closest<HTMLElement>(".pk-process-row");
    const key = row?.getAttribute("data-selection-key");
    const action = actionEl?.getAttribute("data-row-action");
    if (!key || action !== "expand") return null;
    const appId = row?.closest<HTMLElement>(".pk-app-group")?.getAttribute("data-app-id") ?? null;
    return { key, appId, action };
  }

  private restoreRowFocus(snapshot: RowFocusSnapshot | null, rows: AppRow[]): void {
    if (!snapshot) return;
    const app =
      rows.find((row) => encodeURIComponent(processSelectionKey(row)) === snapshot.key) ??
      (snapshot.appId ? rows.find((row) => row.id === snapshot.appId) : undefined);
    const selected = this.selApp;
    const ref = app ? this.rows.get(app.id) : undefined;
    if (app && selected && app.id === selected.id && ref && !ref.caret.disabled) {
      this.safeCaretNav = false;
      if (document.activeElement !== ref.caret) ref.caret.focus({ preventScroll: true });
      return;
    }
    this.safeCaretNav = true;
    if (document.activeElement !== this.scroll) this.scroll.focus({ preventScroll: true });
  }

  private rowCellsForLayout(
    caret: HTMLElement,
    nameCol: HTMLElement,
    procWrap: HTMLElement,
    cpuCol: HTMLElement,
    memCol: HTMLElement,
    gpuCol: HTMLElement,
    downloadCol: HTMLElement,
    uploadCol: HTMLElement,
  ): HTMLElement[] {
    const map: Record<MetricCol, HTMLElement> = {
      procs: procWrap, cpu: cpuCol, mem: memCol, gpu: gpuCol, download: downloadCol, upload: uploadCol, path: procWrap,
    };
    const cells: HTMLElement[] = [caret, nameCol];
    for (const m of layoutForCat(this.s.cat).metrics) cells.push(map[m]);
    return cells;
  }

  // 新建一行（结构骨架，值由 updateRow 填）。
  private buildRow(a: AppRow): RowRefs {
    const { id } = a;
    const wrap = h("div", {
      className: "pk-app-group",
      attrs: { "data-app-id": a.id },
    });

    const caret = h("button", {
      className: "pk-row-caret",
      attrs: { type: "button", "data-row-action": "expand", "aria-label": `${a.name} 的子进程`, "aria-expanded": "false" },
      style: {
        width: "16px", height: "16px", display: "grid", placeItems: "center",
        border: "none", background: "transparent", cursor: "pointer", padding: "0",
      },
      on: { click: (e) => { e.stopPropagation(); this.selectById(id, false); this.toggleExpand(this.findById(id)); } },
    });

    const iconHolder = h("span", { className: "pk-row-icon", style: { display: "inline-flex" } });
    const nameLine = h("div", { className: "t-sm pk-row-name", style: { color: "var(--fg-1)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: "0" } });
    const portsLine = h("span", { className: "pk-row-ports", style: { whiteSpace: "nowrap", flex: "none" } });
    const pathLine = h("span", { className: "pk-row-pid", style: { font: "400 12px/16px var(--font-mono)", color: "var(--fg-3)", whiteSpace: "nowrap", flex: "none" } });
    const nameCol = h("div", { className: "pk-row-main", style: { display: "flex", alignItems: "center", gap: "8px", minWidth: "0" }, children: [iconHolder, nameLine, portsLine, pathLine] });

    const pathMetric = layoutForCat(this.s.cat).metrics.includes("path");
    const procVal = h("span", { style: {
      font: "var(--t-mono-sm)", whiteSpace: "nowrap",
      ...(pathMetric ? { color: "var(--fg-3)", overflow: "hidden", textOverflow: "ellipsis", display: "block" } : {}),
    } });
    const procWrap = h("div", { className: "num", style: { textAlign: pathMetric ? "left" : "right" }, children: [procVal] });
    const cpuVal = h("span", { className: "t-mono", style: { fontSize: "11px", display: "block", textAlign: "right" } });
    const cpuCol = h("div", { style: { textAlign: "right" }, children: [cpuVal] });
    const memVal = h("span", { className: "t-mono", style: { fontSize: "11px", display: "block", textAlign: "right" } });
    const memCol = h("div", { style: { textAlign: "right" }, children: [memVal] });
    const gpuVal = h("span", { className: "t-mono", style: { fontSize: "11px", display: "block", textAlign: "right" } });
    const gpuCol = h("div", { style: { textAlign: "right" }, children: [gpuVal] });
    const downloadVal = h("span", { className: "t-mono", style: { fontSize: "11px", display: "block", textAlign: "right", whiteSpace: "nowrap" } });
    const downloadCol = h("div", { className: "pk-network-download", style: { textAlign: "right" }, children: [downloadVal] });
    const uploadVal = h("span", { className: "t-mono", style: { fontSize: "11px", display: "block", textAlign: "right", whiteSpace: "nowrap" } });
    const uploadCol = h("div", { className: "pk-network-upload", style: { textAlign: "right" }, children: [uploadVal] });

    const row = h("div", {
      className: "pk-process-row",
      attrs: { id: `pk-row-${this.domId(a.id)}`, role: "option", tabindex: "-1", "aria-selected": "false" },
      style: {
        display: "grid", gridTemplateColumns: layoutForCat(this.s.cat).gridTemplate, alignItems: "center", gap: "4px",
        padding: "0 6px 0 12px", height: "38px", cursor: "pointer", position: "relative",
        background: "transparent",
      },
      on: {
        click: () => { this.selectById(id); },
        dblclick: () => this.toggleExpand(this.findById(id)),
      },
      children: this.rowCellsForLayout(caret, nameCol, procWrap, cpuCol, memCol, gpuCol, downloadCol, uploadCol),
    });

    const helperBox = h("div", {
      on: { click: () => this.selectById(id) },
    });
    wrap.appendChild(row);
    wrap.appendChild(helperBox);

    return {
      wrap, row, caret, nameCol, nameLine, pathLine, portsLine, procWrap, procVal,
      cpuCol, cpuVal, memCol, memVal, gpuCol, gpuVal, downloadCol, downloadVal, uploadCol, uploadVal,
      helperBox, iconHolder,
      helpers: [],
      layoutKey: this.layoutKeyFor(this.s.cat),
    };
  }

  private syncRowLayout(ref: RowRefs, layoutKey: string): boolean {
    if (ref.layoutKey === layoutKey) return false;
    const lay = layoutForCat(this.s.cat);
    const pathMetric = lay.metrics.includes("path");
    ref.row.style.gridTemplateColumns = lay.gridTemplate;
    ref.procWrap.style.textAlign = pathMetric ? "left" : "right";
    if (pathMetric) {
      ref.procVal.style.color = "var(--fg-3)";
      ref.procVal.style.overflow = "hidden";
      ref.procVal.style.textOverflow = "ellipsis";
      ref.procVal.style.display = "block";
    } else {
      ref.procVal.style.overflow = "";
      ref.procVal.style.textOverflow = "";
      ref.procVal.style.display = "";
    }
    ref.row.replaceChildren(
      ...this.rowCellsForLayout(
        ref.caret, ref.nameCol, ref.procWrap, ref.cpuCol, ref.memCol, ref.gpuCol, ref.downloadCol, ref.uploadCol,
      ),
    );
    if (ref.helpers.length) {
      for (const item of ref.helpers) item.row.remove();
      ref.helpers.length = 0;
    }
    ref.layoutKey = layoutKey;
    return true;
  }

  private findById(id: string): AppRow | null {
    return this.visible.find((a) => a.id === id) || null;
  }
  private selectById(id: string, focusList = true): void {
    this.locating = undefined;
    this.locatedKey = undefined;
    this.safeCaretNav = false;
    const index = this.visible.findIndex((a) => a.id === id);
    const app = index >= 0 ? this.visible[index] : null;
    if (app) {
      this.selectionFallbackIndex = index;
      this.s.selectedKey = processSelectionKey(app);
      this.update();
      if (focusList) this.scroll.focus({ preventScroll: true });
    }
  }

  private applyRowSelection(ref: RowRefs, selected: boolean): void {
    if (ref.selected === selected) return;
    ref.selected = selected;
    ref.row.toggleAttribute("data-sel", selected);
    ref.wrap.toggleAttribute("data-sel", selected);
    ref.row.setAttribute("aria-selected", String(selected));
  }

  private fillMetricCells(
    ref: RowRefs,
    a: AppRow,
    metrics: readonly MetricCol[],
    layoutChanged: boolean,
  ): void {
    if (metrics.includes("path")) setText(ref.procVal, a.path);
    if (metrics.includes("procs") && (layoutChanged || ref.app?.procs !== a.procs)) {
      setText(ref.procVal, `×${a.procs}`);
      ref.procVal.style.color = a.procs > 1 ? "var(--fg-2)" : "var(--fg-3)";
    }
    if (metrics.includes("cpu")) setText(ref.cpuVal, fmtCpu(a.cpu));
    if (metrics.includes("mem")) setText(ref.memVal, fmtMem(a.mem));
    if (metrics.includes("gpu")) {
      const usage = this.s.gpuUsage.get(processSelectionKey(a));
      setText(ref.gpuVal, usage ? fmtGpu(usage.gpuPct) : "0.0%");
    }
    if (this.s.cat === "net") {
      const usage = this.s.networkUsage.get(processSelectionKey(a));
      setText(ref.downloadVal, usage ? fmtRate(usage.downloadBps) : "采样中");
      setText(ref.uploadVal, usage ? fmtRate(usage.uploadBps) : "采样中");
    }
  }

  private updateRow(
    ref: RowRefs,
    a: AppRow,
    q: string,
    showPorts: boolean,
    selected: boolean,
    metrics: readonly MetricCol[],
    layoutKey: string,
  ): void {
    this.applyRowSelection(ref, selected);

    const layoutChanged = this.syncRowLayout(ref, layoutKey);
    const { cat, showPid } = this.s;
    const canExpand = a.helpers.length > 0;
    const expanded = canExpand && this.s.expanded.has(a.id);
    const prev = ref.app;
    const queryChanged = ref.highlightQuery !== q;
    if (cat !== "net" && cat !== "gpu" && !layoutChanged && prev === a && !queryChanged && ref.expanded === expanded &&
        ref.showPid === showPid && ref.showPorts === showPorts) return;

    if (!prev || prev.snapshotToken !== a.snapshotToken) {
      ref.row.setAttribute("data-selection-key", encodeURIComponent(processSelectionKey(a)));
    }
    if (prev && prev.name !== a.name) ref.caret.setAttribute("aria-label", `${a.name} 的子进程`);
    if (!prev || (prev.helpers.length > 0) !== canExpand || ref.expanded !== expanded) {
      ref.caret.style.cursor = canExpand ? "pointer" : "default";
      ref.caret.setAttribute("aria-expanded", String(expanded));
      ref.caret.disabled = !canExpand;
      if (canExpand) {
        ref.caret.replaceChildren(icon(expanded ? "chevron-down" : "chevron-right", 13, { color: "var(--fg-3)" }));
      } else {
        ref.caret.replaceChildren();
      }
    }

    if (!prev || prev.sys !== a.sys || prev.systemOwned !== a.systemOwned || ref.renderedIcon !== a.iconUrl ||
        prev.name !== a.name || prev.iconKey !== a.iconKey) {
      this.renderIcon(ref, a);
    }
    setHighlightedText(ref.nameLine, a.name, q, queryChanged);
    const portsText = showPorts ? formatListenPorts(a.ports) : "";
    setHighlightedText(ref.portsLine, portsText, q, queryChanged);
    if (ref.portsLine.hidden === !!portsText) ref.portsLine.hidden = !portsText;
    setHighlightedText(ref.pathLine, showPid ? String(a.pid) : "", q, queryChanged);
    if (ref.showPid !== showPid) ref.pathLine.hidden = !showPid;
    this.fillMetricCells(ref, a, metrics, layoutChanged);
    this.updateHelpers(ref, expanded ? a.helpers : [], q, queryChanged, showPid, showPorts);
    ref.app = a;
    ref.highlightQuery = q;
    ref.showPid = showPid;
    ref.showPorts = showPorts;
    ref.expanded = expanded;
  }

  private updateHelpers(ref: RowRefs, helpers: AppRow["helpers"], q: string, queryChanged: boolean, showPid: boolean, showPorts: boolean): void {
    while (ref.helpers.length > helpers.length) ref.helpers.pop()!.row.remove();
    helpers.forEach((helper, i) => {
      let item = ref.helpers[i];
      if (!item) {
        item = this.buildHelperRow();
        ref.helpers.push(item);
        ref.helperBox.appendChild(item.row);
      }
      setHighlightedText(item.name, helper.name, q, queryChanged);
      setText(item.role, helper.role);
      const ports = showPorts ? formatListenPorts(helper.ports) : "";
      setHighlightedText(item.ports, ports, q, queryChanged);
      if (item.ports.hidden === !!ports) item.ports.hidden = !ports;
      setHighlightedText(item.pid, showPid ? String(helper.pid) : "", q, queryChanged);
      if (item.pid.hidden === showPid) item.pid.hidden = !showPid;
      if (item.cpu) setText(item.cpu, fmtCpu(helper.cpu));
      if (item.mem) setText(item.mem, fmtMem(helper.mem));
    });
  }

  private buildHelperRow(): HelperRefs {
    const hr = h("div", {
      className: "pk-helper-row",
      style: {
        display: "grid", gridTemplateColumns: layoutForCat(this.s.cat).gridTemplate, alignItems: "center", gap: "4px",
        padding: "0 6px 0 12px", height: "24px", background: "var(--bg-helper-row)",
      },
    });
    hr.appendChild(h("span"));
    const cell = h("div", {
      style: { display: "flex", alignItems: "center", gap: "8px", minWidth: "0", paddingLeft: "16px", position: "relative" },
    });
    cell.appendChild(h("span", { style: { position: "absolute", left: "5px", top: "-12px", width: "1px", height: "24px", background: "var(--border-2)" } }));
    cell.appendChild(h("span", { style: { position: "absolute", left: "5px", top: "12px", width: "9px", height: "1px", background: "var(--border-2)" } }));
    const name = h("span", { style: { font: "var(--t-mono-sm)", color: "var(--fg-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } });
    const role = h("span", { style: { font: "var(--t-xs)", color: "var(--fg-3)", padding: "0 5px", borderRadius: "4px", background: "var(--bg-elev)", whiteSpace: "nowrap", flex: "none" } });
    const ports = h("span", { className: "pk-row-ports", style: { whiteSpace: "nowrap", flex: "none" } });
    const pid = h("span", { className: "pk-row-pid", style: { font: "400 12px/16px var(--font-mono)", color: "var(--fg-3)", whiteSpace: "nowrap", flex: "none" } });
    cell.append(name, role, ports, pid);
    hr.appendChild(cell);
    const ref: HelperRefs = { row: hr, name, role, ports, pid };
    for (const metric of layoutForCat(this.s.cat).metrics) {
      if (metric === "cpu" || metric === "mem") {
        const value = h("span", { className: "t-mono", style: { fontSize: "11px", color: "var(--fg-3)", textAlign: "right" } });
        ref[metric] = value;
        hr.appendChild(value);
      } else {
        hr.appendChild(h("span"));
      }
    }
    return ref;
  }

  async start(): Promise<void> {
    if (this.bridge.name !== "utools" || typeof (window as { utools?: { onPluginEnter?: unknown } }).utools?.onPluginEnter !== "function") {
      this.trackOpen();
    }
    // 先按系统默认有的分类把界面画出来，能力探测放到后面：它要跑系统命令，不能让列表等它。
    this.categoryOrder = parseCategoryOrder(this.bridge.getPref(CATEGORY_ORDER_PREF_KEY));
    this.hiddenCategories = new Set(parseHiddenCategories(this.bridge.getPref(CATEGORY_HIDDEN_PREF_KEY)));
    const platform = this.bridge.runtimePlatform;
    this.supportedCategories = applyCategoryOrder(
      visibleCategories(platform !== "linux", platform === "mac", platform === "mac"),
      this.categoryOrder,
    );
    this.categories = applyCategoryOrder(
      this.supportedCategories.filter((c) => c.id === "all" || !this.hiddenCategories.has(c.id)),
      this.categoryOrder,
    );
    this.s.cat = restoreCategory(this.savedCategory, this.categories);
    if (this.s.cat !== this.savedCategory) this.bridge.setPref(CATEGORY_PREF_KEY, "all");
    // 可见分类就绪后，按最终分类再校正一次排序偏好。
    const prefs = this.readSortPrefs(this.s.cat);
    const sort = restoreSort(prefs.key, prefs.dir, this.s.cat);
    this.s.sortKey = sort.key;
    this.s.sortDir = sort.dir;
    this.mount();
    this.installKeys();
    this.installUtoolsHooks();
    this.installThemeWatch();
    this.installPollingLifecycle();
    this.primeFromCache();
    this.update();
    this.requestRefresh();
    void this.confirmCapabilities();
  }

  // 探测结果出来后，把这台机器上用不了的分类收起来；正停在那个分类上就退回首个可见分类。
  private async confirmCapabilities(): Promise<void> {
    const [gui, gpu, network] = await Promise.all([
      this.bridge.getGuiCapability(),
      this.bridge.getGpuCapability(),
      this.bridge.getNetworkCapability(),
    ]);
    const confirmed = applyCategoryOrder(
      visibleCategories(gui.status === "supported", gpu.status === "supported", network.status === "supported"),
      this.categoryOrder,
    );
    const removed = this.supportedCategories.filter((category) => !confirmed.some((item) => item.id === category.id));
    this.supportedCategories = confirmed;
    if (!removed.length) return;
    this.cancelTabDrag?.();
    for (const category of removed) {
      const ref = this.categoryBtns[category.id];
      if (ref) ref.btn.style.display = "none";
    }
    this.syncVisibleCategories();
    if (this.catMenuEl && !this.catMenuEl.hidden) this.renderCatMenu();
    if (!this.categories.some((category) => category.id === this.s.cat)) {
      this.setCat(this.categories[0]?.id ?? "all");
    }
  }
}

const rootEl = document.getElementById("app")!;
detectBridge().then((bridge) => {
  const app = new ProcKillApp(rootEl, bridge);
  void app.start();
  (window as any).__prockill = app;
}).catch((error) => {
  const message = error instanceof Error ? error.message : "插件初始化失败，进程数据不可用。";
  console.error("[ProcKill] bootstrap failed", error);
  rootEl.replaceChildren(h("main", {
    attrs: { role: "alert" },
    style: {
      minHeight: "100vh", display: "grid", placeItems: "center", padding: "24px",
      background: "var(--bg-panel)", color: "var(--fg-1)", textAlign: "center",
    },
    children: [h("div", { children: [
      h("div", { style: { font: "var(--t-lg)", marginBottom: "8px" }, text: "插件暂不可用" }),
      h("div", { style: { font: "var(--t-sm)", color: "var(--fg-2)" }, text: message }),
    ] })],
  }));
});
