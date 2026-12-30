import type {
  AppRow,
  Capability,
  GpuCapability,
  GpuSnapshot,
  GuiSnapshot,
  KillOptions,
  KillResult,
  NetworkSnapshot,
  RuntimePlatform,
} from "./types";

export interface UtoolsDbStorage {
  getItem(key: string): unknown;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface UtoolsPluginEntry {
  code?: string;
  type?: string;
  payload?: unknown;
}

export interface UtoolsApi {
  isDarkColors?: () => boolean;
  isMacOS?: () => boolean;
  isWindows?: () => boolean;
  isLinux?: () => boolean;
  getAppVersion?: () => string;
  getUser?: () => { nickname?: string } | null;
  getFileIcon?: (file: string) => string;
  getWindowType?: () => string;
  setSubInput?: (
    onChange: (details: { text: string }) => void,
    placeholder?: string,
    isFocus?: boolean,
  ) => void;
  onSubInputEnter?: (callback: () => void) => void;
  setSubInputValue?: (text: string) => void;
  removeSubInput?: () => void;
  subInputSelect?: () => void;
  subInputFocus?: () => void;
  onPluginEnter?: (callback: (entry: UtoolsPluginEntry) => void) => void;
  onPluginDetach?: (callback: () => void) => void;
  onPluginOut?: (callback: () => void) => void;
  dbStorage?: UtoolsDbStorage;
}

export interface GooseMonitorApi {
  invalidateIcon?(key: string, url: string): void;
  listProcesses(category: string): Promise<AppRow[]>;
  getCachedProcesses?(category: string): AppRow[] | null;
  killProcess(id: string, snapshotToken: string, pids: number[], options?: KillOptions): Promise<KillResult>;
  getRuntimePlatform(): RuntimePlatform;
  getOsVersion?: () => string;
  getArch?: () => string;
  getGuiCapability(): Promise<Capability>;
  getGuiSnapshot(): Promise<GuiSnapshot>;
  getCachedGuiSnapshot?(): GuiSnapshot | null;
  getNetworkCapability(): Promise<Capability>;
  getNetworkSnapshot(): Promise<NetworkSnapshot>;
  getGpuCapability(): Promise<GpuCapability>;
  getGpuSnapshot(): Promise<GpuSnapshot>;
}

declare global {
  const utools: UtoolsApi | undefined;

  interface Window {
    gooseMonitor?: GooseMonitorApi;
    utools?: UtoolsApi;
    ztools?: UtoolsApi;
    __prockillEnter?: (keyword: string, entryCode?: string) => void;
    __prockillOut?: () => void;
    __prockillSubInput?: (text: string) => void;
    __prockillTryKill?: () => void;
    __prockillIconsReady?: (entries: [string, string][]) => void;
    __prockillMoveSel?: (delta: number) => void;
    __prockillHostKey?: (key: string) => void;
    __prockillHostInactive?: boolean;
  }
}
