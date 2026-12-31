/* 关闭动效：全部发生在被关闭的那一行里，不依赖右上角提示。
   按下回车 → 行内进度扫过、图标收紧转圈；
   确认退出 → 数字归零、图标碎成小块被吹散、整行溶解并收起；
   关闭失败 → 进度退回、整行抖动，留下短暂的失败标记。 */
import { h } from "./atoms";

export interface KillFxTarget {
  /** 整组容器（overflow: hidden），动效不会溢出这一行。 */
  wrap: HTMLElement;
  icon: HTMLElement;
  nameCol: HTMLElement;
  /** 退出后归零的数值单元。 */
  values: HTMLElement[];
}

export interface KillFx {
  /** 已确认退出。返回 true 表示该行转为离场残影，由动效自行移除，调用方不得再复用。 */
  leave(): boolean;
  fail(label: string): void;
}

type KillFxState = "pending" | "leave" | "fail";

const LEAVE_MS = 740;
const LEAVE_CALM_MS = 500;
const FAIL_MS = 2400;
const SHARDS = 3;

const cleanups = new WeakMap<HTMLElement, () => void>();
const prefersCalm = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export const isLeavingRow = (node: Node | null): boolean =>
  node instanceof HTMLElement && node.dataset.kill === "leave";

/** 切换分类或搜索时立即清掉残影，不让它混进新的列表。 */
export function dropLeavingRows(root: HTMLElement): void {
  for (const el of root.querySelectorAll('[data-kill="leave"]')) el.remove();
}

function begin({ wrap, nameCol }: KillFxTarget, state: KillFxState, label: string) {
  cleanups.get(wrap)?.();
  // 强制结算样式，连续触发时抖动才会从头播放。
  void wrap.offsetWidth;
  const fill = h("span", { className: "pk-kill-fill", attrs: { "aria-hidden": "true" } });
  wrap.appendChild(fill);
  let tag: HTMLElement | null = null;
  let timer: number | undefined;

  const set = (next: KillFxState, text: string): void => {
    tag?.remove();
    tag = h("span", { className: "pk-kill-tag", attrs: { "aria-hidden": "true" }, text });
    nameCol.appendChild(tag);
    wrap.dataset.kill = next;
  };
  const cleanup = (): void => {
    window.clearTimeout(timer);
    fill.remove();
    tag?.remove();
    delete wrap.dataset.kill;
    cleanups.delete(wrap);
  };
  const after = (ms: number, done: () => void): void => {
    window.clearTimeout(timer);
    timer = window.setTimeout(done, ms);
  };
  set(state, label);
  cleanups.set(wrap, cleanup);
  return { fill, set, cleanup, after };
}

/** 未发出关闭请求就被拒绝：只抖动并标记，不出现进度。 */
export function denyKillFx(target: KillFxTarget, label: string): void {
  const fx = begin(target, "fail", label);
  fx.after(FAIL_MS, fx.cleanup);
}

export function startKillFx(target: KillFxTarget): KillFx {
  const { wrap } = target;
  const calm = prefersCalm();
  const fx = begin(target, "pending", "正在关闭");

  // 关闭耗时不可预知，越接近末端越慢，确认退出后才走完最后一段。
  let sweep = fx.fill.animate([
    { transform: "translateX(-100%)", easing: "cubic-bezier(.2,.8,.3,1)" },
    { transform: "translateX(-58%)", offset: 0.08, easing: "cubic-bezier(.3,.5,.5,1)" },
    { transform: "translateX(-24%)", offset: 0.4, easing: "ease-out" },
    { transform: "translateX(-8%)" },
  ], { duration: calm ? 0 : 6000, fill: "forwards" });

  const settle = (to: string, duration: number): void => {
    const from = getComputedStyle(fx.fill).transform;
    sweep.cancel();
    sweep = fx.fill.animate([{ transform: from }, { transform: to }], {
      duration: calm ? 0 : duration, easing: "cubic-bezier(.2,.8,.3,1)", fill: "forwards",
    });
  };

  if (!calm) {
    wrap.animate([
      { transform: "scale(1)" },
      { transform: "scale(.982)", offset: 0.35 },
      { transform: "scale(1)" },
    ], { duration: 240, easing: "ease-out" });
  }

  return {
    leave() {
      const height = wrap.isConnected ? wrap.offsetHeight : 0;
      if (!height) {
        fx.cleanup();
        return false;
      }
      settle("translateX(0)", 200);
      fx.set("leave", "已关闭");
      // 残影只供观看，读屏和选择逻辑都不应再碰到它。
      wrap.setAttribute("aria-hidden", "true");
      wrap.removeAttribute("data-app-id");
      for (const el of wrap.querySelectorAll("[id]")) el.removeAttribute("id");
      if (!calm) {
        rollToZero(target.values);
        shatterIcon(wrap, target.icon);
        wrap.animate([
          { height: `${height}px`, marginTop: "1px", marginBottom: "1px" },
          { height: "0px", marginTop: "0px", marginBottom: "0px" },
        ], { delay: 470, duration: 260, easing: "cubic-bezier(.4,0,.2,1)", fill: "forwards" });
      }
      fx.after(calm ? LEAVE_CALM_MS : LEAVE_MS, () => wrap.remove());
      return true;
    },
    fail(label) {
      if (!wrap.isConnected) {
        fx.cleanup();
        return;
      }
      settle("translateX(-100%)", 360);
      fx.set("fail", label);
      fx.after(FAIL_MS, fx.cleanup);
    },
  };
}

/** CPU、内存等数值滚动到 0，保留原有单位和小数位。 */
function rollToZero(values: HTMLElement[]): void {
  const items = values.flatMap((el) => {
    const match = el.isConnected ? /^(×?)(\d+(?:\.\d+)?)(\D*)$/.exec(el.textContent ?? "") : null;
    if (!match) return [];
    return [{ el, prefix: match[1], from: Number(match[2]), digits: match[2].split(".")[1]?.length ?? 0, unit: match[3] }];
  });
  const start = performance.now();
  const frame = (now: number): void => {
    const t = Math.min(1, Math.max(0, (now - start) / 260));
    const left = (1 - t) ** 3;
    for (const { el, prefix, from, digits, unit } of items) {
      el.textContent = `${prefix}${(from * left).toFixed(digits)}${unit}`;
    }
    if (t < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/** 把图标切成小块，沿行内向右吹散。 */
function shatterIcon(wrap: HTMLElement, holder: HTMLElement): void {
  const source = holder.firstElementChild;
  const box = holder.getBoundingClientRect();
  if (!source || !box.width) return;
  const base = wrap.getBoundingClientRect();
  const size = box.width / SHARDS;
  const reach = Math.min(base.width * 0.42, 300);
  const cluster = h("span", {
    className: "pk-kill-shards",
    attrs: { "aria-hidden": "true" },
    style: {
      left: `${box.left - base.left}px`, top: `${box.top - base.top}px`,
      width: `${box.width}px`, height: `${box.height}px`,
    },
  });
  for (let row = 0; row < SHARDS; row += 1) {
    for (let col = 0; col < SHARDS; col += 1) {
      const piece = source.cloneNode(true) as HTMLElement;
      Object.assign(piece.style, { position: "absolute", left: `${-col * size}px`, top: `${-row * size}px` });
      const shard = h("span", {
        style: { left: `${col * size}px`, top: `${row * size}px`, width: `${size}px`, height: `${size}px` },
        children: [piece],
      });
      cluster.appendChild(shard);
      const x = 24 + Math.random() * reach;
      const y = (Math.random() - 0.5) * 30;
      const spin = (Math.random() - 0.5) * 540;
      shard.animate([
        { transform: "none", opacity: 1 },
        { transform: `translate(${x * 0.7}px, ${y}px) rotate(${spin * 0.7}deg)`, opacity: 1, offset: 0.6 },
        { transform: `translate(${x}px, ${y * 0.6}px) rotate(${spin}deg) scale(.4)`, opacity: 0 },
      ], {
        // 右侧的碎块先走，看起来是被一阵风带离。
        delay: 130 + (SHARDS - 1 - col) * 24 + Math.random() * 30,
        duration: 340 + Math.random() * 160,
        easing: "cubic-bezier(.2,.6,.4,1)",
        fill: "both",
      });
    }
  }
  holder.style.visibility = "hidden";
  wrap.appendChild(cluster);
  cluster.animate([
    { transform: "scale(.82)" },
    { transform: "scale(1.16)", offset: 0.65 },
    { transform: "scale(1)" },
  ], { duration: 150, easing: "ease-out" });
}
