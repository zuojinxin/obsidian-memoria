// ================= 实时 Markdown 输入框 =================
// 借鉴 obsidian-kanban 的做法：从 Obsidian 自带的 Markdown 嵌入编辑器里拿到
// 内部 MarkdownEditor 类，用它替换 textarea。
//
// 这样 `![[图片.png]]` 在光标不在该行时会被渲染成真正的图片，而不是源码；
// 同时仍保留 Obsidian 的 Markdown 编辑能力、撤销栈、链接/图片点击等。

import { App, TFile } from "obsidian";
import type { TextEditorLike } from "./textarea-utils";

type AnyEditor = {
  cm: any;
  editor: any;
  set(value: string): void;
  get(): string;
  load(): void;
  unload(): void;
  focus?(): void;
  onUpdate?: (...args: any[]) => void;
};

let cachedEditorClass: any = null;

/** 从 Obsidian 的临时 Markdown 嵌入中提取 MarkdownEditor 构造函数。
 *  和 Kanban 插件 RB() 的做法一致；只取类，不保留临时 embed。 */
export function getMarkdownEditorClass(app: App): any {
  if (cachedEditorClass) return cachedEditorClass;
  const registry = (app as any).embedRegistry;
  const embedFactory = registry?.embedByExtension?.md;
  if (typeof embedFactory !== "function") {
    throw new Error("Obsidian MarkdownEditor 不可用");
  }
  const embed = embedFactory(
    { app, containerEl: createDiv(), state: {} },
    null,
    ""
  );
  if (!embed) throw new Error("无法创建 MarkdownEditor 实例");
  try {
    embed.load();
    embed.editable = true;
    embed.showEditor();
    const editMode = embed.editMode;
    if (!editMode) throw new Error("MarkdownEditor 编辑模式不可用");
    const proto = Object.getPrototypeOf(Object.getPrototypeOf(editMode));
    cachedEditorClass = proto?.constructor;
    if (!cachedEditorClass) throw new Error("无法获取 MarkdownEditor 类");
    return cachedEditorClass;
  } finally {
    try {
      embed.unload?.();
    } catch {
      /* ignore */
    }
  }
}

export interface LiveMarkdownInputOptions {
  app: App;
  parent: HTMLElement;
  file: TFile | null;
  value?: string;
  placeholder?: string;
  className?: string;
  /** 文档发生变化时触发；仅 docChanged，不包含单纯光标移动。 */
  onChange?: (value: string) => void;
  /** 编辑区内容尺寸变化（例如图片 embed 加载完成）时触发。 */
  onResize?: () => void;
}

/**
 * 一个接近 textarea 的 MarkdownEditor 适配器。
 *
 * 保留 value / selectionStart / selectionEnd / setSelectionRange / focus /
 * blur / addEventListener / closest / setCssStyles 等现有 view 代码依赖的
 * 接口，让现有输入框逻辑无需整体重写。
 */
export class LiveMarkdownInput implements TextEditorLike {
  readonly containerEl: HTMLElement;
  readonly cm: any;
  private readonly inst: AnyEditor;
  private readonly placeholderEl: HTMLElement;
  private file: TFile | null;
  private readonly inputHandlers = new Set<any>();
  private readonly onChange?: (value: string) => void;
  private readonly onResize?: () => void;
  private readonly resizeObserver: ResizeObserver | null = null;
  private readonly nativeCleanup: Array<() => void> = [];
  private destroyed = false;

  constructor(options: LiveMarkdownInputOptions) {
    this.file = options.file;
    this.onChange = options.onChange;
    this.onResize = options.onResize;
    this.containerEl = options.parent.createDiv({
      cls: ["memoria-live-editor", options.className ?? ""]
        .filter(Boolean)
        .join(" "),
    });
    this.placeholderEl = this.containerEl.createDiv({
      cls: "memoria-live-placeholder",
      text: options.placeholder ?? "",
    });

    const EditorClass = getMarkdownEditorClass(options.app);
    const owner = {
      app: options.app,
      showSearch: () => {},
      toggleMode: () => {},
      onMarkdownScroll: () => {},
      getMode: () => "source",
      scroll: 0,
      editMode: null,
      get editor() {
        return self.inst?.editor ?? null;
      },
      get file() {
        return self.file;
      },
      get path() {
        return self.file?.path ?? "";
      },
    };
    // owner 需要在 new 之前引用 self.inst；先保存 this。
    const self = this;
    this.inst = new EditorClass(options.app, this.containerEl, owner) as AnyEditor;
    this.inst.load();
    this.cm = this.inst.cm;

    // 包装 onUpdate：只有文档变化才通知输入框 listener；光标移动不触发。
    const originalOnUpdate = this.inst.onUpdate;
    this.inst.onUpdate = (update: any, ...rest: any[]) => {
      originalOnUpdate?.apply(this.inst, [update, ...rest]);
      if (update?.docChanged) this.emitInput();
    };

    this.inst.set(options.value ?? "");
    this.cm.contentDOM?.addEventListener("focus", this.handleFocus);
    this.cm.contentDOM?.addEventListener("blur", this.handleBlur);
    this.nativeCleanup.push(() => {
      this.cm.contentDOM?.removeEventListener("focus", this.handleFocus);
      this.cm.contentDOM?.removeEventListener("blur", this.handleBlur);
    });
    if (typeof ResizeObserver !== "undefined" && this.cm.contentDOM) {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.destroyed) this.onResize?.();
      });
      this.resizeObserver.observe(this.cm.contentDOM);
    }
    this.updatePlaceholder();
  }

  private handleFocus = (): void => {
    this.containerEl.addClass("is-focused");
  };

  private handleBlur = (): void => {
    this.containerEl.removeClass("is-focused");
  };

  private emitInput(): void {
    if (this.destroyed) return;
    this.updatePlaceholder();
    const event = new Event("input");
    for (const handler of this.inputHandlers) {
      if (typeof handler === "function") handler(event);
      else handler.handleEvent(event);
    }
    this.onChange?.(this.value);
  }

  private updatePlaceholder(): void {
    this.placeholderEl.toggleClass("is-hidden", this.value.length > 0);
  }

  private getTarget(type: string): EventTarget | null {
    if (!this.cm) return null;
    if (type === "focus" || type === "blur" || type === "input") {
      return this.cm.contentDOM;
    }
    if (type === "scroll") return this.cm.scrollDOM;
    return this.cm.dom;
  }

  private getCapture(type: string, options?: boolean | AddEventListenerOptions): boolean | AddEventListenerOptions | undefined {
    if (type === "keydown" || type === "paste" || type === "dragover" || type === "drop") {
      if (typeof options === "boolean") return true;
      return { ...(options ?? {}), capture: true };
    }
    return options;
  }

  get value(): string {
    return this.inst?.get?.() ?? "";
  }

  set value(next: string) {
    this.inst?.set?.(next);
    // 程序化设置草稿/编辑内容时，把光标放到末尾，后续粘贴或输入不会跑到开头。
    this.setSelectionRange(next.length, next.length);
    this.updatePlaceholder();
  }

  get selectionStart(): number {
    return this.cm?.state?.selection?.main?.from ?? 0;
  }

  get selectionEnd(): number {
    return this.cm?.state?.selection?.main?.to ?? 0;
  }

  setSelectionRange(start: number, end: number): void {
    if (!this.cm?.dispatch) return;
    const length = this.value.length;
    const from = Math.max(0, Math.min(start, length));
    const to = Math.max(0, Math.min(end, length));
    this.cm.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
  }

  /** 替换一段内容；进入 CodeMirror 事务，保留撤销栈。 */
  replaceRange(start: number, end: number, text: string): void {
    if (!this.cm?.dispatch) return;
    const length = this.value.length;
    const from = Math.max(0, Math.min(start, length));
    const to = Math.max(0, Math.min(end, length));
    this.cm.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    this.cm.focus();
  }

  insertText(text: string): void {
    this.replaceRange(this.selectionStart, this.selectionEnd, text);
  }

  focus(): void {
    this.cm?.focus?.();
  }

  blur(): void {
    this.cm?.contentDOM?.blur?.();
  }

  contains(node: Node | null): boolean {
    return !!node && this.containerEl.contains(node);
  }

  closest(selector: string): Element | null {
    return this.containerEl.closest(selector);
  }

  getBoundingClientRect(): DOMRect {
    return this.containerEl.getBoundingClientRect();
  }

  get scrollTop(): number {
    return this.cm?.scrollDOM?.scrollTop ?? 0;
  }

  set scrollTop(value: number) {
    if (this.cm?.scrollDOM) this.cm.scrollDOM.scrollTop = value;
  }

  get scrollHeight(): number {
    return this.cm?.scrollDOM?.scrollHeight ?? this.containerEl.scrollHeight;
  }

  get style(): CSSStyleDeclaration {
    return this.containerEl.style;
  }

  get classList(): DOMTokenList {
    return this.containerEl.classList;
  }

  setCssStyles(styles: Partial<CSSStyleDeclaration>): void {
    this.containerEl.setCssStyles(styles);
  }

  addClass(...classes: string[]): void {
    this.containerEl.addClass(...classes);
  }

  removeClass(...classes: string[]): void {
    this.containerEl.removeClass(...classes);
  }

  toggleClass(classes: string | string[], value?: boolean): void {
    const list = Array.isArray(classes) ? classes : [classes];
    for (const cls of list) {
      if (value === undefined) this.containerEl.classList.toggle(cls);
      else this.containerEl.classList.toggle(cls, value);
    }
  }

  setAttr(name: string, value: string | null): void {
    this.containerEl.setAttr(name, value);
    if (name === "placeholder") {
      this.placeholderEl.setText(value ?? "");
      this.updatePlaceholder();
    }
    if (this.cm?.contentDOM) this.cm.contentDOM.setAttr(name, value);
  }

  addEventListener(type: "keydown", handler: (ev: KeyboardEvent) => void, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: "paste", handler: (ev: ClipboardEvent) => void, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: "dragover" | "drop", handler: (ev: DragEvent) => void, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: "input" | "focus" | "blur" | "scroll", handler: (ev: Event) => void, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, handler: any, options?: boolean | AddEventListenerOptions): void;
  addEventListener(
    type: string,
    handler: any,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (type === "input") {
      this.inputHandlers.add(handler);
      return;
    }
    const target = this.getTarget(type);
    target?.addEventListener(type, handler, this.getCapture(type, options));
  }

  removeEventListener(
    type: string,
    handler: any,
    options?: boolean | EventListenerOptions
  ): void {
    if (type === "input") {
      this.inputHandlers.delete(handler);
      return;
    }
    const target = this.getTarget(type);
    target?.removeEventListener(type, handler, this.getCapture(type, options));
  }

  setFile(file: TFile | null): void {
    this.file = file;
  }

  /** 让编辑器外层跟随内容高度（用于看板快捷输入 / 卡片编辑弹窗）。 */
  autoSize(maxHeight: number): void {
    const contentHeight = this.scrollHeight + 2;
    this.containerEl.setCssStyles({
      height: `${Math.max(26, Math.min(contentHeight, maxHeight))}px`,
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    for (const cleanup of this.nativeCleanup) cleanup();
    this.inputHandlers.clear();
    try {
      this.inst?.unload?.();
    } catch {
      /* ignore */
    }
  }
}
