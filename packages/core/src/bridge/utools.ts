/* uTools bridge：调 preload.js 暴露的 window.gooseMonitor.*（Node child_process 实现）。
   合并在 preload 侧完成。偏好用 utools.dbStorage 持久化。 */
import type {
  PlatformBridge, AppRow, CategoryId, KillOptions, KillResult, Capability, GuiSnapshot, NetworkSnapshot, GpuCapability, GpuSnapshot,
} from "../types";

export class UtoolsBridge implements PlatformBridge {
  readonly name = "utools" as const;
  readonly runtimePlatform = window.gooseMonitor!.getRuntimePlatform();

  getGuiCapability(): Promise<Capability> { return window.gooseMonitor!.getGuiCapability(); }
  getGuiSnapshot(): Promise<GuiSnapshot> { return window.gooseMonitor!.getGuiSnapshot(); }
  getCachedGuiSnapshot(): GuiSnapshot | null { return window.gooseMonitor!.getCachedGuiSnapshot?.() ?? null; }
  getNetworkCapability(): Promise<Capability> { return window.gooseMonitor!.getNetworkCapability(); }
  getNetworkSnapshot(): Promise<NetworkSnapshot> { return window.gooseMonitor!.getNetworkSnapshot(); }
  getGpuCapability(): Promise<GpuCapability> { return window.gooseMonitor!.getGpuCapability(); }
  getGpuSnapshot(): Promise<GpuSnapshot> { return window.gooseMonitor!.getGpuSnapshot(); }

  async listProcesses(category: CategoryId): Promise<AppRow[]> {
    return (await window.gooseMonitor!.listProcesses(category)) as AppRow[];
  }

  getCachedProcesses(category: CategoryId): AppRow[] | null {
    return window.gooseMonitor!.getCachedProcesses?.(category) ?? null;
  }

  async killProcess(row: AppRow, options?: KillOptions): Promise<KillResult> {
    const pids = row.allPids && row.allPids.length ? row.allPids : [row.pid];
    return (await window.gooseMonitor!.killProcess(
      row.id,
      row.snapshotToken,
      pids,
      options?.allowSystem ? { allowSystem: true } : undefined,
    )) as KillResult;
  }

  getPref(key: string): string | null {
    const u = window.utools;
    if (u?.dbStorage) {
      try {
        const v = u.dbStorage.getItem(key);
        return v == null ? null : String(v);
      } catch { /* fall through */ }
    }
    try { return localStorage.getItem(key); } catch { return null; }
  }
  setPref(key: string, value: string): void {
    const u = window.utools;
    if (u?.dbStorage) {
      try {
        u.dbStorage.setItem(key, value);
        return;
      } catch { /* fall through */ }
    }
    try { localStorage.setItem(key, value); } catch { /* ignore */ }
  }
  getOsVersion(): string { return window.gooseMonitor?.getOsVersion?.() ?? ""; }
  getArch(): string { return window.gooseMonitor?.getArch?.() ?? ""; }
}
