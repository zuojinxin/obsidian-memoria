// ================= 图片网格渲染 =================
// 把笔记内容中的所有图片引用（![[...]] 或 ![](...)）提取出来，
// 用朋友圈/浮墨式九宫格布局单独渲染。
// 同时返回剥离掉图片的文本，让 Markdown 渲染器只渲染文字。

import { App, TFile } from "obsidian";
import { t } from "./i18n";
import { replaceTextareaRange, TextEditorLike } from "./textarea-utils";

export interface ExtractResult {
  /** 剥离图片后的纯文本（保留其他 markdown） */
  text: string;
  /** 提取出的图片 src 列表（已转换为可访问的 URL） */
  images: ImageRef[];
}

export interface ImageRef {
  /** 在 vault 里的相对路径（wikilink 时） */
  vaultPath?: string;
  /** 最终 <img src="..."> 用的 URL */
  src: string;
  /** alt 文本，用于无障碍 */
  alt: string;
}

const RE_WIKI_IMG = /!\[\[([^\]]+?)(?:\|([^\]]*))?\]\]/g;
const RE_MD_IMG = /!\[([^\]]*)\]\(([^)]+)\)/g;
let activeLightboxClose: (() => void) | null = null;

/** 判断扩展名是不是图片 */
export function isImageExt(ext: string): boolean {
  return /^(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(ext);
}

/** 解析图片文件：metadataCache 在刚 createBinary 后可能还没索引，加路径 / 文件名回退。 */
export function resolveImageFile(app: App, link: string, sourceFile: string): TFile | null {
  const file = app.metadataCache.getFirstLinkpathDest(link, sourceFile);
  if (file instanceof TFile) return file;
  const byPath = app.vault.getAbstractFileByPath(link);
  if (byPath instanceof TFile) return byPath;
  const name = (link.split("/").pop() ?? link).toLowerCase();
  return app.vault.getFiles().find((f) => f.name.toLowerCase() === name) ?? null;
}

/**
 * 从内容里提取所有图片引用
 */
export function extractImages(
  app: App,
  content: string,
  sourceFile: string
): ExtractResult {
  const images: ImageRef[] = [];

  // 1) ![[xxx.png]] 风格
  let stripped = content.replace(RE_WIKI_IMG, (_full, link: string, alt?: string) => {
    const trimmed = link.trim();
    const ext = (trimmed.split(".").pop() ?? "").toLowerCase();
    if (!isImageExt(ext)) return _full; // 不是图片就保留原样（可能是嵌入笔记）

    const file = resolveImageFile(app, trimmed, sourceFile);
    if (!(file instanceof TFile)) {
      // 找不到文件，保留原文以便用户感知
      return _full;
    }
    const src = app.vault.getResourcePath(file);
    images.push({ vaultPath: file.path, src, alt: alt ?? file.basename });
    return ""; // 从文本中剥离
  });

  // 2) ![alt](url) 风格
  stripped = stripped.replace(RE_MD_IMG, (_full, alt: string, url: string) => {
    const u = url.trim();
    // 仅当 URL 看起来是图片时才剥离
    const ext = u.split(/[?#]/)[0].split(".").pop() ?? "";
    if (!isImageExt(ext) && !u.startsWith("data:image/")) {
      return _full;
    }
    let src = u;
    // 相对 vault 的路径也尝试转
    if (!u.startsWith("http") && !u.startsWith("data:")) {
      const file = resolveImageFile(app, u, sourceFile);
      if (file instanceof TFile) {
        src = app.vault.getResourcePath(file);
      }
    }
    images.push({ src, alt: alt || "image" });
    return "";
  });

  // 清理因剥离造成的多余空行
  const text = stripped
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { text, images };
}

/**
 * 从剪贴板 / 拖拽数据中取出图片文件。
 * 粘贴图片时优先 items（文件流），拖拽时通常只有 files。
 */
export function imageFilesFromData(data: DataTransfer | null, fromClipboard = false): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (fromClipboard) {
    for (const item of Array.from(data.items ?? [])) {
      if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (!files.length) {
    for (const file of Array.from(data.files ?? [])) {
      if (file.type.startsWith("image/")) files.push(file);
    }
  }
  return files;
}

/** 在 textarea 光标处插入图片 Markdown 引用，并保留 undo 栈。 */
export function insertImageReference(textarea: TextEditorLike, vaultPath: string): void {
  const fileName = vaultPath.split("/").pop() ?? vaultPath;
  const ref = `![[${fileName}]]`;
  const value = textarea.value;
  const start = textarea.selectionStart ?? value.length;
  const end = textarea.selectionEnd ?? start;
  const before = value.slice(0, start);
  const after = value.slice(end);
  const prefix = before && !before.endsWith("\n") ? "\n" : "";
  const suffix = after ? (after.startsWith("\n") ? "" : "\n") : "\n";
  replaceTextareaRange(textarea, start, end, `${prefix}${ref}${suffix}`);
}

/** 编辑器里的图片缩略图条：不改变 Markdown，只把图片引用可视化。 */
export function renderEditorImageStrip(
  parent: HTMLElement,
  images: ImageRef[],
  onZoom: (index: number) => void
): void {
  parent.empty();
  if (!images.length) {
    parent.addClass("is-empty");
    return;
  }
  parent.removeClass("is-empty");
  const strip = parent.createDiv({ cls: "memoria-editor-images" });
  images.forEach((image, idx) => {
    const cell = strip.createDiv({ cls: "memoria-editor-image-cell" });
    const el = cell.createEl("img", {
      cls: "memoria-editor-image",
      attr: { src: image.src, alt: image.alt, loading: "lazy" },
    });
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      onZoom(idx);
    });
  });
}

/** 打开系统文件选择器，回调选中的图片文件。 */
export function pickImageFiles(onFiles: (files: File[]) => void): void {
  const input = activeDocument.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.multiple = true;
  input.style.display = "none";
  const cleanup = () => input.remove();
  input.addEventListener("change", () => {
    const files = Array.from(input.files ?? []).filter((file) => file.type.startsWith("image/"));
    cleanup();
    if (files.length) onFiles(files);
  }, { once: true });
  input.addEventListener("cancel", cleanup, { once: true });
  activeDocument.body.appendChild(input);
  input.click();
}

/**
 * 渲染图片网格到 parent 容器
 */
export function renderImageGrid(
  parent: HTMLElement,
  images: ImageRef[],
  onZoom: (index: number) => void
): void {
  if (images.length === 0) return;

  const grid = parent.createDiv({
    cls: `memoria-img-grid memoria-img-grid-${Math.min(images.length, 9)}`,
  });

  // 最多显示 9 张，多余用 +N 蒙版
  const display = images.slice(0, 9);
  display.forEach((img, idx) => {
    const cell = grid.createDiv({ cls: "memoria-img-cell" });
    const el = cell.createEl("img", {
      cls: "memoria-img",
      attr: {
        src: img.src,
        alt: img.alt,
        loading: "lazy",
      },
    });
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      onZoom(idx);
    });
    // 最后一格 & 还有更多
    if (idx === 8 && images.length > 9) {
      const overlay = cell.createDiv({ cls: "memoria-img-overlay" });
      overlay.setText(`+${images.length - 9}`);
      overlay.addEventListener("click", (e) => {
        e.stopPropagation();
        onZoom(8);
      });
    }
  });
}

/**
 * 给 MarkdownRenderer 内联出来的图片绑定单击放大。
 * 图片引用来自 extractImages 时可直接复用；来自外部 Markdown 时按 DOM 图片兜底。
 */
export function bindInlineImageZoom(container: HTMLElement, images: ImageRef[]): void {
  const nodes = Array.from(container.querySelectorAll<HTMLImageElement>("img"));
  if (!nodes.length) return;

  const zoomImages: ImageRef[] = nodes.map((img, idx) => {
    const domSrc = img.getAttribute("src") || img.src;
    const matched =
      images.find((item) => item.src === domSrc || item.src === img.src) ??
      images[idx];
    return (
      matched ?? {
        src: img.src || domSrc,
        alt: img.alt || "image",
      }
    );
  });

  nodes.forEach((img, idx) => {
    if (img.dataset.memoriaZoomBound === "1") return;
    img.dataset.memoriaZoomBound = "1";
    img.classList.add("memoria-zoomable-image");
    img.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openLightbox(zoomImages, idx);
    });
  });
}

/**
 * 弹出 lightbox 放大查看图片
 */
export function openLightbox(images: ImageRef[], startIndex: number): void {
  activeLightboxClose?.();
  let cur = startIndex;
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  let dragging = false;
  let dragged = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartOffsetX = 0;
  let dragStartOffsetY = 0;
  const backdrop = activeDocument.body.createDiv({ cls: "memoria-lightbox" });
  const stage = backdrop.createDiv({ cls: "memoria-lightbox-stage" });
  const imgEl = stage.createEl("img", { cls: "memoria-lightbox-img" });
  const counter = backdrop.createDiv({ cls: "memoria-lightbox-counter" });

  const applyScale = () => {
    imgEl.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;
    imgEl.toggleClass("is-zoomed", scale > 1);
    counter.setText(`${cur + 1} / ${images.length} · ${Math.round(scale * 100)}%`);
  };
  applyScale();

  const closeBtn = backdrop.createEl("button", {
    cls: "memoria-lightbox-close",
    text: "×",
    attr: { "aria-label": t("lightbox.close") },
  });

  const prevBtn = backdrop.createEl("button", {
    cls: "memoria-lightbox-nav memoria-lightbox-prev",
    text: "‹",
    attr: { "aria-label": t("lightbox.prev") },
  });
  const nextBtn = backdrop.createEl("button", {
    cls: "memoria-lightbox-nav memoria-lightbox-next",
    text: "›",
    attr: { "aria-label": t("lightbox.next") },
  });

  const update = () => {
    imgEl.src = images[cur].src;
    imgEl.alt = images[cur].alt;
    prevBtn.style.visibility = cur > 0 ? "visible" : "hidden";
    nextBtn.style.visibility = cur < images.length - 1 ? "visible" : "hidden";
    scale = 1;
    offsetX = 0;
    offsetY = 0;
    applyScale();
  };
  update();

  const close = () => {
    backdrop.remove();
    activeDocument.removeEventListener("keydown", onKey);
    backdrop.removeEventListener("wheel", onWheel);
    if (activeLightboxClose === close) activeLightboxClose = null;
  };
  activeLightboxClose = close;
  const prev = () => {
    if (cur > 0) {
      cur--;
      update();
    }
  };
  const next = () => {
    if (cur < images.length - 1) {
      cur++;
      update();
    }
  };

  const onWheel = (e: WheelEvent) => {
    // 直接滚轮缩放，不需要按 Ctrl/⌘。
    if (e.deltaY === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const factor = Math.exp(-e.deltaY * 0.0015);
    scale = Math.max(0.5, Math.min(5, scale * factor));
    if (scale <= 1) {
      offsetX = 0;
      offsetY = 0;
    }
    applyScale();
  };
  backdrop.addEventListener("wheel", onWheel, { passive: false });
  counter.setAttr("title", "滚轮缩放");

  const onPointerDown = (e: PointerEvent) => {
    if (scale <= 1 || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    dragged = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragStartOffsetX = offsetX;
    dragStartOffsetY = offsetY;
    imgEl.addClass("is-dragging");
    imgEl.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!dragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (Math.abs(dx) + Math.abs(dy) > 3) dragged = true;
    offsetX = dragStartOffsetX + dx;
    offsetY = dragStartOffsetY + dy;
    applyScale();
  };
  const endDrag = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    imgEl.removeClass("is-dragging");
    if (imgEl.hasPointerCapture?.(e.pointerId)) {
      imgEl.releasePointerCapture(e.pointerId);
    }
    // click 事件在 pointerup 之后同步触发；等这一轮结束后再清掉拖拽标记。
    window.setTimeout(() => {
      if (!dragging) dragged = false;
    }, 0);
  };
  imgEl.addEventListener("pointerdown", onPointerDown);
  imgEl.addEventListener("pointermove", onPointerMove);
  imgEl.addEventListener("pointerup", endDrag);
  imgEl.addEventListener("pointercancel", endDrag);

  closeBtn.addEventListener("click", close);
  prevBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    prev();
  });
  nextBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    next();
  });
  // 点击背景关闭，但点图片不关
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop || e.target === stage) close();
  });
  imgEl.addEventListener("click", (e) => {
    e.stopPropagation();
    if (dragged) {
      dragged = false;
      return;
    }
    // 放大后拖动查看细节时，单击图片不再误触“下一张”。
    if (scale > 1) return;
    next();
  });

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
    else if (e.key === "ArrowLeft") prev();
    else if (e.key === "ArrowRight") next();
  };
  activeDocument.addEventListener("keydown", onKey);
}
