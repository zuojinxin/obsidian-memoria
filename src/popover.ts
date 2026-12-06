// ================= Memoria+ 浮层基础设施 =================
// 看板 / 卡片弹窗 / 到期面板共用的 popover：
//   - 统一走 activeDocument（弹窗里也能正确定位）
//   - 视口钳制：下方放不下就翻到 anchor 上方，左右不出界
//   - 点外部关闭（点在 anchor 内部不算，避免"关了又立刻重开"）
//   - Esc 只关浮层，不会连带把外层 Modal 关掉（用 keymap scope 抢在 Modal 之前）
//   - 窗口缩放 / 滚动时跟随 anchor
// 同一时刻只保留一个 Memoria 浮层，新开时自动收起旧的。

import { App, Scope } from "obsidian";

export interface PopoverApi {
  /** 关闭浮层（幂等） */
  close: () => void;
  /** 内容高度变化后重新定位 */
  reposition: () => void;
}

export interface PopoverOptions {
  anchor: HTMLElement;
  /** 根节点额外 class，例如 "memoria-dp" */
  cls?: string;
  /** 固定宽度（px）；不传则按内容自适应 */
  width?: number;
  /** 与 anchor 的水平对齐方式 */
  align?: "left" | "center" | "right";
  /** 相对 anchor 的额外水平偏移 */
  offsetX?: number;
  /** 与 anchor 的垂直间距 */
  gap?: number;
  /** 构建内容；需要重排时调用 api.reposition() */
  build: (el: HTMLElement, api: PopoverApi) => void;
  /** 关闭时回调（只触发一次） */
  onClose?: () => void;
}

const VIEWPORT_MARGIN = 8;

const openPopovers = new Set<PopoverApi>();

/** Obsidian 没有全局 app 类型声明，从当前窗口上取 */
function currentApp(): App | null {
  const win = activeDocument.defaultView as unknown as { app?: App } | null;
  return win?.app ?? null;
}

/** 收起当前所有 Memoria 浮层（切换看板 / 打开弹窗时用） */
export function closeAllPopovers(): void {
  for (const api of Array.from(openPopovers)) api.close();
}

export function openPopover(opts: PopoverOptions): PopoverApi {
  // 同一时刻只留一个：日期面板 / 优先级菜单 / 列菜单互斥
  closeAllPopovers();

  const doc = activeDocument;
  const win = doc.defaultView ?? window;
  const pop = doc.body.createDiv({ cls: `memoria-popover ${opts.cls ?? ""}`.trim() });
  if (opts.width) pop.style.width = `${opts.width}px`;

  let closed = false;
  let scopePushed = false;
  // Esc：压一个 keymap scope 抢在外层 Modal 的 scope 前面，
  // 否则在弹窗里按 Esc 会把弹窗一起关掉。
  const app = currentApp();
  const scope = new Scope();
  scope.register([], "Escape", (evt) => {
    evt.preventDefault();
    close();
    return true;
  });

  const place = () => {
    if (closed || !pop.isConnected) return;
    // anchor 被重渲染 / 关闭弹窗带走时，浮层跟着收，不要孤零零挂在那儿
    if (!opts.anchor.isConnected) {
      close();
      return;
    }
    const a = opts.anchor.getBoundingClientRect();
    const p = pop.getBoundingClientRect();
    const vw = win.innerWidth || doc.documentElement.clientWidth;
    const vh = win.innerHeight || doc.documentElement.clientHeight;
    const gap = opts.gap ?? 6;

    let left: number;
    if (opts.align === "right") left = a.right - p.width;
    else if (opts.align === "center") left = a.left + a.width / 2 - p.width / 2;
    else left = a.left + (opts.offsetX ?? 0);
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - p.width - VIEWPORT_MARGIN));

    let top = a.bottom + gap;
    if (top + p.height > vh - VIEWPORT_MARGIN) {
      const above = a.top - gap - p.height;
      // 上方空间够就翻上去；都不够就贴着视口底边，保证按钮可见
      top = above >= VIEWPORT_MARGIN ? above : Math.max(VIEWPORT_MARGIN, vh - p.height - VIEWPORT_MARGIN);
    }

    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    openPopovers.delete(api);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("scroll", onReflow, true);
    win.removeEventListener("resize", onReflow);
    if (scopePushed) app?.keymap.popScope(scope);
    pop.remove();
    opts.onClose?.();
  };

  const onPointerDown = (evt: PointerEvent) => {
    const target = evt.target instanceof Node ? evt.target : null;
    if (!target) return;
    if (pop.contains(target)) return;
    // 点在 anchor 自身（或它的子元素）上：由 anchor 自己的 handler 决定是否重开
    if (opts.anchor.contains(target)) return;
    close();
  };

  const onKeyDown = (evt: KeyboardEvent) => {
    if (evt.key !== "Escape") return;
    // 只吃这一下：不让 Esc 继续冒泡把外层 Modal 也关掉
    evt.preventDefault();
    evt.stopPropagation();
    close();
  };

  const onReflow = () => place();

  const api: PopoverApi = { close, reposition: place };

  opts.build(pop, api);
  openPopovers.add(api);

  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("scroll", onReflow, true);
  win.addEventListener("resize", onReflow);

  if (app) {
    app.keymap.pushScope(scope);
    scopePushed = true;
  }

  place();
  return api;
}
