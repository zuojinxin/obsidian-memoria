import { setIcon } from "obsidian";
import { t } from "./i18n";
import { openPopover, PopoverApi } from "./popover";

export interface TagOption {
  tag: string;
  count: number;
  /** 最近一次用于 Memoria 笔记的时间戳；0 表示没有记录 */
  lastUsed: number;
  /** 搜索词在现有标签里找不到时生成的“新建标签”项 */
  isNew?: boolean;
}

const MAX_RESULTS = 80;

function normalizeQuery(query: string): string {
  return query.trim().replace(/^#+/, "").toLowerCase();
}

function cleanNewTag(query: string): string {
  const tag = query.trim().replace(/^#+/, "");
  // Obsidian 标签不能包含空白，避免把一句搜索词插成非法标签
  return tag && !/\s/.test(tag) ? tag : "";
}

function scoreTag(tag: string, query: string): number {
  const name = tag.toLowerCase();
  if (name === query) return 100;
  if (name.startsWith(query)) return 80;
  const segments = name.split("/");
  if (segments.some((segment) => segment.startsWith(query))) return 60;
  if (name.includes(query)) return 40;
  // 轻量模糊匹配：允许字符不连续，但保持顺序
  let cursor = 0;
  for (const char of name) {
    if (char === query[cursor]) cursor += 1;
    if (cursor === query.length) return 20;
  }
  return -1;
}

export function openTagPicker(opts: {
  anchor: HTMLElement;
  options: TagOption[];
  onChoose: (tag: string) => void;
}): void {
  const base = [...opts.options].sort(
    (a, b) =>
      b.lastUsed - a.lastUsed ||
      b.count - a.count ||
      a.tag.localeCompare(b.tag)
  );
  const total = base.length;

  let popover: PopoverApi | null = null;

  openPopover({
    anchor: opts.anchor,
    cls: "memoria-dp memoria-tag-popover",
    width: 304,
    gap: 6,
    build: (pop, handle) => {
      popover = handle;

      const head = pop.createDiv({ cls: "memoria-tag-picker-head" });
      const searchIcon = head.createSpan({
        cls: "memoria-tag-picker-search-icon",
      });
      setIcon(searchIcon, "search");
      const input = head.createEl("input", {
        cls: "memoria-tag-picker-input",
        type: "text",
        attr: {
          autocapitalize: "off",
          spellcheck: "false",
          placeholder: total
            ? t("tagPicker.placeholder", { count: total })
            : t("tagPicker.placeholderEmpty"),
          "aria-label": t("toolbar.pickTag"),
        },
      });

      const listEl = pop.createDiv({ cls: "memoria-tag-picker-list" });
      const foot = pop.createDiv({ cls: "memoria-tag-picker-foot" });
      foot.createSpan({
        cls: "memoria-tag-picker-hint",
        text: `↑↓ ${t("tagPicker.choose")} · ↵ ${t("tagPicker.insert")}`,
      });
      foot.createSpan({
        cls: "memoria-tag-picker-hint",
        text: `esc ${t("tagPicker.close")}`,
      });

      let current: TagOption[] = [];
      let active = 0;
      let rows: HTMLElement[] = [];

      const choose = (option: TagOption | undefined) => {
        if (!option?.tag) return;
        popover?.close();
        opts.onChoose(option.tag);
      };

      const getMatches = (raw: string): TagOption[] => {
        const query = normalizeQuery(raw);
        if (!query) return base.slice(0, MAX_RESULTS);

        const ranked = base
          .map((option) => ({ option, score: scoreTag(option.tag, query) }))
          .filter((entry) => entry.score >= 0)
          .sort(
            (a, b) =>
              b.score - a.score ||
              b.option.lastUsed - a.option.lastUsed ||
              b.option.count - a.option.count ||
              a.option.tag.localeCompare(b.option.tag)
          )
          .map((entry) => entry.option)
          .slice(0, MAX_RESULTS);

        const newTag = cleanNewTag(raw);
        if (
          ranked.length === 0 &&
          newTag &&
          !base.some((option) => option.tag.toLowerCase() === newTag.toLowerCase())
        ) {
          ranked.unshift({
            tag: newTag,
            count: 0,
            lastUsed: 0,
            isNew: true,
          });
        }
        return ranked;
      };

      const syncActive = () => {
        rows.forEach((row, index) => {
          row.toggleClass("is-active", index === active);
        });
        rows[active]?.scrollIntoView({ block: "nearest" });
      };

      const render = () => {
        current = getMatches(input.value);
        active = Math.min(active, Math.max(0, current.length - 1));
        listEl.empty();
        rows = [];

        if (!current.length) {
          listEl.createDiv({
            cls: "memoria-tag-picker-empty",
            text: t("tagPicker.noMatch"),
          });
          return;
        }

        current.forEach((option, index) => {
          const row = listEl.createEl("button", {
            cls: "memoria-tag-picker-row",
            attr: { type: "button", title: option.isNew ? option.tag : `#${option.tag}` },
          });
          if (option.isNew) row.addClass("is-new");
          row.createSpan({ cls: "memoria-tag-picker-hash", text: "#" });
          row.createSpan({ cls: "memoria-tag-picker-name", text: option.tag });
          row.createSpan({
            cls: "memoria-tag-picker-count",
            text: option.isNew ? t("tagPicker.new") : String(option.count),
          });
          row.addEventListener("mousedown", (evt) => evt.preventDefault());
          row.addEventListener("mouseenter", () => {
            active = index;
            syncActive();
          });
          row.addEventListener("click", () => choose(option));
          rows.push(row);
        });

        syncActive();
      };

      input.addEventListener("input", () => {
        active = 0;
        render();
      });
      input.addEventListener("keydown", (evt) => {
        if (!rows.length) return;
        if (evt.key === "ArrowDown") {
          evt.preventDefault();
          active = Math.min(active + 1, rows.length - 1);
          syncActive();
        } else if (evt.key === "ArrowUp") {
          evt.preventDefault();
          active = Math.max(active - 1, 0);
          syncActive();
        } else if (evt.key === "Enter") {
          evt.preventDefault();
          choose(current[active]);
        }
      });

      render();
      window.setTimeout(() => input.focus(), 0);
    },
  });
}
