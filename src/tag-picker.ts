import { App, SuggestModal } from "obsidian";
import { t } from "./i18n";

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

export class TagPickerModal extends SuggestModal<TagOption> {
  constructor(
    app: App,
    private readonly options: TagOption[],
    private readonly onChoose: (tag: string) => void
  ) {
    super(app);
    this.setPlaceholder(
      options.length
        ? t("tagPicker.placeholder", { count: options.length })
        : t("tagPicker.placeholderEmpty")
    );
    this.setInstructions([
      { command: "↑↓", purpose: t("tagPicker.choose") },
      { command: "↵", purpose: t("tagPicker.insert") },
      { command: "esc", purpose: t("tagPicker.close") },
    ]);
  }

  onOpen(): void {
    super.onOpen();
    this.modalEl.addClass("memoria-tag-picker-modal");
  }

  getSuggestions(query: string): TagOption[] {
    const q = normalizeQuery(query);
    if (!q) {
      return [...this.options]
        .sort(
          (a, b) =>
            b.lastUsed - a.lastUsed ||
            b.count - a.count ||
            a.tag.localeCompare(b.tag)
        )
        .slice(0, MAX_RESULTS);
    }

    const ranked = this.options
      .map((option) => ({ option, score: scoreTag(option.tag, q) }))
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

    if (!this.options.some((option) => option.tag.toLowerCase() === q)) {
      ranked.unshift({
        tag: query.trim().replace(/^#+/, ""),
        count: 0,
        lastUsed: 0,
        isNew: true,
      });
    }
    return ranked;
  }

  renderSuggestion(item: TagOption, el: HTMLElement): void {
    el.addClass("memoria-tag-picker-item");
    if (item.isNew) el.addClass("is-new");

    el.createSpan({ cls: "memoria-tag-picker-hash", text: "#" });
    el.createSpan({ cls: "memoria-tag-picker-name", text: item.tag });

    const meta = el.createSpan({ cls: "memoria-tag-picker-meta" });
    meta.setText(item.isNew ? t("tagPicker.new") : String(item.count));
  }

  onChooseSuggestion(item: TagOption): void {
    if (!item.tag) return;
    this.onChoose(item.tag);
  }
}
