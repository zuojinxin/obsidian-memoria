// ================= Memoria+ 看板视图 =================
// 主区域多列看板：自建看板 / 自定义列 / 任务卡 + 笔记卡 / 拖拽换列。
// 数据全部读写 Memoria/Boards/*.md，不依赖 kanban 插件。
//
// 渲染策略：整块看板只建一次骨架，之后按「列」增量更新——
//   - 列签名没变就整列不动（滚动位置、hover、拖拽中的状态都不会被打断）
//   - 快捷输入框是常驻节点，重画列时会被原样搬回去并恢复焦点
//   - 拖拽用绝对定位的插入线指示落点，不改变布局

import {
  App,
  ItemView,
  MarkdownRenderer,
  Menu,
  Modal,
  Notice,
  Setting,
  WorkspaceLeaf,
  setIcon,
  TFile,
  ViewStateResult,
} from "obsidian";
import {
  Board,
  BoardCard,
  BoardColumn,
  BoardPriority,
  BoardStore,
  INBOX_BOARD_PATH,
  INBOX_BOARD_NAME,
  INBOX_TODO_COLUMN,
  INBOX_DONE_COLUMN,
  cardIsComplete,
  getDoneColumnName,
  isArchiveColumn,
  parseBoardPriority,
  withBoardPriority,
} from "./boards";
import { MemoStore } from "./store";
import { collectInboxDone, inboxMemoKey } from "./inbox";
import { RESERVED_TAGS } from "./types";
import type { Memo, MemoriaSettings } from "./types";
import { fmtDate, fmtTime, stripMemoTags } from "./parser";
import { t } from "./i18n";
import { showCardMenu } from "./card-menu";
import { openDuePicker } from "./duepicker";
import { closeAllPopovers, openPopover } from "./popover";
import { createBackButton } from "./view-back";
import { WrapHandler } from "./textarea-utils";
import { LiveMarkdownInput } from "./live-editor";
import {
  imageFilesFromData,
  insertImageReference,
  pickImageFiles,
  extractImages,
  bindInlineImageZoom,
} from "./image-grid";
import {
  ParsedTask,
  compareTasks,
  dueDayOffset,
  formatDueDay,
  formatDueToken,
  parseTaskRaw,
  parseTasks,
  stripDueMarkers,
} from "./tasks";

export const VIEW_TYPE_MEMORIA_BOARD = "memoria-board-view";

type InboxView = "todo" | "today" | "week" | "starred";

/** 看板卡片用 aria-labelledby 指向可见内容，避免 aria-label 触发 Obsidian 的悬浮提示。 */
let boardCardLabelSeq = 0;
function nextBoardCardLabelId(kind: string): string {
  boardCardLabelSeq += 1;
  return `memoria-board-${kind}-label-${boardCardLabelSeq}`;
}

const PRIORITY_OPTIONS: Array<{ value: BoardPriority; label: string }> = [
  { value: "high", label: "高优先级" },
  { value: "medium", label: "中优先级" },
  { value: "low", label: "低优先级" },
  { value: "none", label: "无优先级" },
];

/** 默认收件箱手动排序的稳定 key：同一 memo 里同一时间戳下的同一条任务 */
function inboxOrderKey(task: ParsedTask): string {
  return `${task.memo.file}\u0001${task.memo.time}\u0001${task.rawText}`;
}

const REMINDER_SHORT: Record<string, string> = {
  准时: "准时",
  提前5分钟: "5分钟前",
  提前15分钟: "15分钟前",
  提前30分钟: "30分钟前",
  提前1小时: "1小时前",
  提前1天: "1天前",
  提前3天: "3天前",
};

const REPEAT_SHORT: Record<string, string> = {
  每天: "每天",
  每周: "每周",
  每月: "每月",
  每年: "每年",
  每周工作日: "工作日",
};

/** 提醒 / 重复在卡片和弹窗里的短文案 */
function shortReminder(value: string | null): string {
  if (!value) return "";
  return REMINDER_SHORT[value] ?? value;
}
function shortRepeat(value: string | null): string {
  if (!value) return "";
  return REPEAT_SHORT[value] ?? value;
}

function openPriorityPicker(
  anchor: HTMLElement,
  value: BoardPriority,
  onChange: (priority: BoardPriority) => void
): void {
  openPopover({
    anchor,
    cls: "memoria-priority-popover",
    width: 168,
    // 旗标按钮总在容器右缘，右对齐才不会把菜单顶出容器
    align: "right",
    build: (pop, api) => {
      for (const option of PRIORITY_OPTIONS) {
        const btn = pop.createEl("button", {
          cls: `memoria-priority-option is-${option.value}`,
          attr: { type: "button" },
        });
        setIcon(btn.createSpan({ cls: "memoria-priority-flag" }), "flag");
        btn.createSpan({ cls: "memoria-priority-label", text: option.label });
        if (option.value === value) {
          btn.addClass("is-active");
          setIcon(btn.createSpan({ cls: "memoria-priority-check" }), "check");
        }
        btn.addEventListener("click", () => {
          api.close();
          onChange(option.value);
        });
      }
    },
  });
}

interface ColumnRefs {
  el: HTMLElement;
  head: HTMLElement;
  cards: HTMLElement;
  foot: HTMLElement;
  sig: string;
}

interface DragInfo {
  path: string;
  from: string;
  index: number;
  system: boolean;
}

interface ColumnDragInfo {
  path: string;
  name: string;
  index: number;
  el: HTMLElement;
}

interface ColumnDropInfo {
  index: number;
  mode: "swap" | "insert";
}

interface ComposerHandle {
  column: string;
  type: "task" | "note";
  el: HTMLElement;
  input: LiveMarkdownInput;
  close: () => void;
}

/** 收件箱 memo 里可能残留旧版快捷输入产生的双层任务标记：
 *  `- [ ] - [ ] 你好`。展示时压成一层，避免卡片上出现字面量 `[ ]`。 */
function normalizeMemoTaskLine(line: string): string {
  return line.replace(
    /^(\s*[-*+]\s+\[[ xX]\]\s+)(?:[-*+]\s+\[[ xX]\]\s+)+/,
    "$1"
  );
}

/** 收件箱卡片上的日期统一由卡片级日期胶囊展示，任务行里不再重复显示 token。 */
function stripMemoDisplayDue(line: string): string {
  const match = line.match(/^(\s*[-*+]\s+\[[ xX]\]\s+)(.*)$/);
  if (!match) return line;
  return match[1] + stripDueMarkers(match[2]);
}

export class MemoriaBoardView extends ItemView {
  private boards: BoardStore;
  private memos: MemoStore;
  boardPath: string;
  private inboxView: InboxView = "todo";
  private unsubscribe: (() => void) | null = null;
  private memosUnsub: (() => void) | null = null;

  private headEl: HTMLElement | null = null;
  private colsEl: HTMLElement | null = null;
  private headSig = "";
  private colRefs = new Map<string, ColumnRefs>();
  private ghostEl: HTMLElement | null = null;
  private composer: ComposerHandle | null = null;
  private boardPickerAnchor: HTMLElement | null = null;
  private boardPickerPopover: ReturnType<typeof openPopover> | null = null;
  private drag: DragInfo | null = null;
  private columnDrag: ColumnDragInfo | null = null;
  private dropLine: HTMLElement | null = null;
  private dragGhost: HTMLElement | null = null;
  private dragGhostLayer: HTMLElement | null = null;
  private dragGhostSource: HTMLElement | null = null;
  private dragGhostMove: ((event: DragEvent) => void) | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    boards: BoardStore,
    memos: MemoStore,
    boardPath: string,
    private settings: MemoriaSettings,
    private persistSettings: () => Promise<void>
  ) {
    super(leaf);
    this.boards = boards;
    this.memos = memos;
    this.boardPath = boardPath;
  }

  getViewType(): string {
    return VIEW_TYPE_MEMORIA_BOARD;
  }

  getDisplayText(): string {
    const board = this.boards.getCached().find((b) => b.path === this.boardPath);
    return board ? `看板 · ${board.name}` : "Memoria 看板";
  }

  getIcon(): string {
    return "square-kanban";
  }

  getState(): Record<string, unknown> {
    return { boardPath: this.boardPath, inboxView: this.inboxView };
  }

  async setState(
    state: { boardPath?: string; inboxView?: string } | Record<string, unknown>,
    result: ViewStateResult
  ): Promise<void> {
    const path = typeof state?.boardPath === "string" ? state.boardPath : "";
    if (path && path !== this.boardPath) this.resetBoardDom();
    if (path) this.boardPath = path;
    if (
      state?.inboxView === "today" ||
      state?.inboxView === "week" ||
      state?.inboxView === "starred" ||
      state?.inboxView === "todo"
    ) {
      this.inboxView = state.inboxView;
    }
    await super.setState(state, result);
    this.render();
    this.refreshTabTitle();
    window.setTimeout(() => this.refreshTabTitle(), 0);
    this.app.workspace.trigger("layout-change");
  }

  async onOpen(): Promise<void> {
    this.unsubscribe = this.boards.onChange(() => {
      this.render();
      this.refreshTabTitle();
    });
    // 默认收件箱的卡片直接来自 Memoria，任务一变动就重画
    this.memosUnsub = this.memos.onChange(() => {
      if (this.isSystemBoard()) this.render();
    });
    this.render();
    window.setTimeout(() => this.refreshTabTitle(), 0);
  }

  async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.memosUnsub?.();
    this.memosUnsub = null;
    this.composer?.close();
    this.composer = null;
    this.endDrag();
    closeAllPopovers();
  }

  private isSystemBoard(): boolean {
    return this.boardPath === INBOX_BOARD_PATH;
  }

  private getBoard(): Board | null {
    if (this.isSystemBoard()) {
      if (this.inboxView === "today") return this.buildMemoBoard("today");
      if (this.inboxView === "week") return this.buildMemoBoard("week");
      if (this.inboxView === "starred") return this.buildMemoBoard("starred");
      return this.buildInboxBoard();
    }
    return this.boards.getCached().find((b) => b.path === this.boardPath) ?? null;
  }

  /** 默认收件箱按用户上次拖拽的顺序排；没保存过就保持日期 / 优先级排序 */
  private applyInboxOrder(cards: BoardCard[], order: string[] | undefined): BoardCard[] {
    if (!order?.length) return cards;
    const rank = new Map(order.map((key, index) => [key, index]));
    return cards
      .map((card, index) => ({
        card,
        index,
        rank: card.sourceTask ? rank.get(inboxOrderKey(card.sourceTask)) : undefined,
      }))
      .sort((a, b) => {
        if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
        if (a.rank !== undefined) return -1;
        if (b.rank !== undefined) return 1;
        return a.index - b.index;
      })
      .map((entry) => entry.card);
  }

  private async saveInboxOrder(column: string, cards: BoardCard[]): Promise<void> {
    const keys = cards
      .map((card) => (card.sourceTask ? inboxOrderKey(card.sourceTask) : ""))
      .filter((key) => key.length > 0);
    if (column === INBOX_DONE_COLUMN) this.settings.inboxDoneOrder = keys;
    else this.settings.inboxTodoOrder = keys;
    await this.persistSettings();
  }

  private forgetInboxArchivedKey(key: string): void {
    const keys = this.settings.inboxArchivedKeys ?? [];
    if (!keys.includes(key)) return;
    this.settings.inboxArchivedKeys = keys.filter((item) => item !== key);
    void this.persistSettings();
  }

  /** 把 Memoria 里的任务按 memo 聚合成卡片：一条 memo 只有一张卡片。
   *  只要里面还有未完成任务，这张卡片就在「待办」；全部完成才进「已完成」。 */
  private buildInboxBoard(): Board {
    const archivedKeys = new Set(this.settings.inboxArchivedKeys ?? []);
    const state = collectInboxDone(
      this.memos.getAll(),
      this.app,
      archivedKeys,
      (key) => this.forgetInboxArchivedKey(key)
    );
    const toCard = (entry: { memo: Memo; completedAt: number }): BoardCard => {
      const card = this.memoCard(entry.memo);
      card.completedAt = entry.completedAt;
      return card;
    };
    const todo = state.todo.map((memo) => this.memoCard(memo));
    const done = state.done.map(toCard);
    return {
      path: INBOX_BOARD_PATH,
      name: INBOX_BOARD_NAME,
      doneColumn: INBOX_DONE_COLUMN,
      system: true,
      columns: [
        {
          name: INBOX_TODO_COLUMN,
          cards: this.applyInboxOrder(todo, this.settings.inboxTodoOrder),
        },
        {
          name: INBOX_DONE_COLUMN,
          // 完成卡按完成时间倒序；applyInboxOrder 只对任务卡生效，保留历史行为。
          cards: this.applyInboxOrder(done, this.settings.inboxDoneOrder),
        },
      ],
    };
  }

  /** 今天 / 本周 / 收藏：直接铺 Memoria 对应视图里的内容。
   *   一条 memo 一张笔记卡，任务作为正文内容一起显示。 */
  private buildMemoBoard(kind: Exclude<InboxView, "todo">): Board {
    const all = this.memos.getAll();
    const now = new Date();
    const todayStr = fmtDate(now);
    let memos: Memo[];
    let column: string;
    if (kind === "today") {
      memos = all.filter((memo) => memo.date === todayStr);
      column = "今天";
    } else if (kind === "week") {
      const monday = new Date(now);
      const dow = (now.getDay() + 6) % 7;
      monday.setDate(now.getDate() - dow);
      monday.setHours(0, 0, 0, 0);
      const nextMonday = new Date(monday);
      nextMonday.setDate(monday.getDate() + 7);
      memos = all.filter(
        (memo) => memo.datetime >= monday && memo.datetime < nextMonday
      );
      column = "本周";
    } else {
      memos = all.filter((memo) => memo.isStarred);
      column = "收藏";
    }
    const archivedKeys = new Set(this.settings.inboxArchivedKeys ?? []);
    memos = memos.filter((memo) => {
      const key = inboxMemoKey(memo);
      if (!archivedKeys.has(key)) return true;
      // 归档后如果源笔记重新出现未完成任务，让它回到看板视图。
      if (parseTasks(memo).some((task) => !task.checked)) {
        this.forgetInboxArchivedKey(key);
        return true;
      }
      return false;
    });
    memos.sort((a, b) => b.datetime.getTime() - a.datetime.getTime());
    const cards: BoardCard[] = [];
    for (const memo of memos) {
      // 今天 / 本周 / 收藏是笔记视图：一条 memo 只铺一张笔记卡，
      // 正文里的任务继续作为卡片内容显示，不再拆成独立任务卡。
      cards.push(this.memoCard(memo));
    }
    return {
      path: INBOX_BOARD_PATH,
      name: INBOX_BOARD_NAME,
      doneColumn: null,
      system: true,
      columns: [{ name: column, cards }],
    };
  }

  private taskCard(task: ParsedTask): BoardCard {
    return {
      type: "task",
      raw: task.rawText,
      checked: task.checked,
      body: task.body,
      sourceTask: task,
    };
  }

  private memoCard(memo: Memo): BoardCard {
    const text = stripMemoTags(memo.content).text.trim();
    const lines = text.split("\n").map((line) => line.replace(/\s+$/, ""));
    let firstIndex = 0;
    while (firstIndex < lines.length && !lines[firstIndex].trim()) firstIndex++;
    const first = lines[firstIndex] ?? memo.time;
    const firstIsTask = /^\s*[-*+]\s+\[[ xX]\]\s+/.test(first);
    const tasks = parseTasks(memo);
    const firstMeta = parseTaskRaw(first);
    const dueTask = tasks.find((task) => task.due) ?? null;
    const dueInfo = dueTask
      ? {
          due: dueTask.due,
          dueTime: dueTask.dueTime,
          reminder: dueTask.reminder,
          repeat: dueTask.repeat,
        }
      : firstMeta.due
        ? firstMeta
        : null;
    // 收件箱的一条 memo 可能以任务列表开头。不要把第一行任务当成标题，
    // 否则第一项会显示成字面量 `[ ]`，而且没有可勾选的 checkbox。
    if (firstIsTask) {
      const body = lines
        .slice(firstIndex)
        .map((line) => stripMemoDisplayDue(normalizeMemoTaskLine(line)));
      return {
        type: "note",
        raw: "",
        checked: false,
        body,
        due: dueInfo?.due ?? null,
        dueTime: dueInfo?.dueTime ?? null,
        reminder: dueInfo?.reminder ?? null,
        repeat: dueInfo?.repeat ?? null,
        sourceMemo: memo,
      };
    }
    const firstText = stripDueMarkers(
      first
        .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, "")
        .replace(/^\s*[-*+]\s+/, "")
        .trim()
    );
    // 看板笔记卡展示完整正文；此前只取前 4 行，长笔记会被截断且无法在卡片上发现。
    const body = lines
      .slice(firstIndex + 1)
      .map((line) => stripMemoDisplayDue(normalizeMemoTaskLine(line)));
    return {
      type: "note",
      raw: firstText || memo.time,
      checked: false,
      body,
      due: dueInfo?.due ?? null,
      dueTime: dueInfo?.dueTime ?? null,
      reminder: dueInfo?.reminder ?? null,
      repeat: dueInfo?.repeat ?? null,
      sourceMemo: memo,
    };
  }

  /* ============================ 渲染 ============================ */

  /** 换看板 / 视图时把旧骨架整个丢掉 */
  private resetBoardDom(): void {
    this.composer?.close();
    this.composer = null;
    this.colRefs.clear();
    this.ghostEl = null;
    this.headEl = null;
    this.colsEl = null;
    this.headSig = "";
    this.hideDropLine();
    closeAllPopovers();
    this.contentEl.empty();
    this.contentEl.removeClass("memoria-board-root");
  }

  private render(): void {
    const root = this.contentEl;
    if (!root.hasClass("memoria-board-root") || !this.headEl || !this.colsEl) {
      root.empty();
      root.addClass("memoria-board-root");
      this.headEl = root.createDiv({ cls: "memoria-board-header" });
      this.colsEl = root.createDiv({ cls: "memoria-board-columns" });
      this.bindColumnReorder();
      this.headSig = "";
      this.colRefs.clear();
      this.ghostEl = null;
    }

    root.toggleClass("is-compact", this.settings.boardDensity === "compact");

    const board = this.getBoard();
    if (!board) {
      this.headEl.addClass("memoria-hidden");
      this.colsEl.empty();
      this.colRefs.clear();
      this.ghostEl = null;
      const empty = this.colsEl.createDiv({ cls: "memoria-board-empty" });
      empty.createDiv({ cls: "memoria-board-empty-title", text: "还没有打开看板" });
      empty.createDiv({
        cls: "memoria-board-empty-desc",
        text: "新建一块看板，或者从已有看板里选一个。",
      });
      const btn = empty.createEl("button", {
        cls: "memoria-board-btn mod-cta",
        text: "选择 / 新建看板",
      });
      btn.addEventListener("click", () => this.openPicker(btn));
      return;
    }

    this.headEl.removeClass("memoria-hidden");
    this.renderHeader(board);
    this.renderColumns(board);
  }

  private switchBoard(path: string): void {
    if (path !== this.boardPath) this.resetBoardDom();
    this.boardPath = path;
    this.render();
    this.refreshTabTitle();
    this.app.workspace.trigger("layout-change");
  }

  private openPicker(anchor?: HTMLElement): void {
    if (!anchor) {
      new BoardPickerModal(this.app, this.boards, (path) =>
        this.switchBoard(path)
      ).open();
      return;
    }

    if (this.boardPickerAnchor === anchor && this.boardPickerPopover) {
      this.boardPickerPopover.close();
      this.boardPickerAnchor = null;
      this.boardPickerPopover = null;
      return;
    }

    this.boardPickerPopover?.close();
    this.boardPickerPopover = null;
    this.boardPickerAnchor = anchor;
    this.boardPickerPopover = openBoardPickerPopover({
      boards: this.boards,
      currentPath: this.boardPath,
      anchor,
      openBoard: (path) => {
        if (path !== this.boardPath) this.switchBoard(path);
      },
      createBoard: () =>
        new NewBoardModal(this.app, this.boards, (path) =>
          this.switchBoard(path)
        ).open(),
      onClose: () => {
        if (this.boardPickerAnchor === anchor) {
          this.boardPickerAnchor = null;
          this.boardPickerPopover = null;
        }
      },
    });
  }

  /** Obsidian 没有公开 updateHeader 的类型，但运行时存在 */
  private refreshTabTitle(): void {
    (this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
  }

  private inboxTabCount(key: InboxView): number {
    if (key === "todo") {
      let n = 0;
      for (const memo of this.memos.getAll()) {
        if (parseTasks(memo).some((task) => !task.checked)) n++;
      }
      return n;
    }
    return this.buildMemoBoard(key).columns[0]?.cards.length ?? 0;
  }

  private renderHeader(board: Board): void {
    const head = this.headEl!;
    const total = board.columns.reduce((n, c) => n + c.cards.length, 0);
    const todoCards =
      board.columns.find((c) => c.name === INBOX_TODO_COLUMN)?.cards.length ?? 0;
    const doneCards =
      board.columns.find((c) => c.name === INBOX_DONE_COLUMN)?.cards.length ?? 0;
    const counts = board.system
      ? (["todo", "today", "week", "starred"] as InboxView[]).map((k) => this.inboxTabCount(k))
      : [];
    const sig = JSON.stringify([
      board.path,
      board.name,
      board.system,
      this.inboxView,
      total,
      board.columns.length,
      doneCards,
      counts,
    ]);
    if (sig === this.headSig) return;
    this.headSig = sig;

    head.empty();
    const titleWrap = head.createDiv({ cls: "memoria-board-title-wrap" });
    const line = titleWrap.createDiv({ cls: "memoria-board-title-line" });
    createBackButton(this.app, this.leaf, line);
    line.createSpan({ cls: "memoria-board-title", text: board.name });
    line.createSpan({
      cls: "memoria-board-sub",
      text: board.system
        ? this.inboxView === "todo"
          ? `${todoCards} 张待办`
          : `${total} 条记录 · 与 Memoria 笔记同步`
        : `${total} 张卡片 · ${board.columns.length} 列`,
    });

    if (board.system) {
      const tabs = titleWrap.createDiv({
        cls: "memoria-board-tabs",
        attr: { role: "tablist" },
      });
      const items: Array<{ key: InboxView; label: string }> = [
        { key: "todo", label: "待办" },
        { key: "today", label: "今天" },
        { key: "week", label: "本周" },
        { key: "starred", label: "收藏" },
      ];
      items.forEach((item, i) => {
        const tab = tabs.createEl("button", {
          cls: "memoria-board-tab",
          attr: { type: "button", role: "tab" },
          text: item.label,
        });
        if (counts[i] > 0) {
          tab.createSpan({ cls: "memoria-board-tab-count", text: String(counts[i]) });
        }
        const active = this.inboxView === item.key;
        tab.toggleClass("is-active", active);
        tab.setAttribute("aria-selected", String(active));
        tab.addEventListener("click", () => {
          if (this.inboxView === item.key) return;
          this.inboxView = item.key;
          this.composer?.close();
          this.render();
          this.app.workspace.requestSaveLayout();
        });
      });
    }

    const tools = head.createDiv({ cls: "memoria-board-tools" });
    const switchBtn = tools.createEl("button", {
      cls: "memoria-board-btn memoria-board-icon-btn",
      attr: { type: "button", "aria-label": "切换看板", title: "切换看板" },
    });
    setIcon(switchBtn, "layout-dashboard");
    switchBtn.addEventListener("click", () => this.openPicker(switchBtn));

    if (board.system) return;

    const more = tools.createEl("button", {
      cls: "memoria-board-btn memoria-board-icon-btn",
      attr: { type: "button", "aria-label": "更多", title: "更多" },
    });
    setIcon(more, "more-horizontal");
    more.addEventListener("click", (evt) => {
      const menu = new Menu();
      menu.addItem((i) =>
        i.setTitle("添加列").setIcon("columns-3").onClick(() => this.promptAddColumn(board))
      );
      menu.addItem((i) =>
        i
          .setTitle("紧凑模式")
          .setIcon("rows-3")
          .setChecked(this.settings.boardDensity === "compact")
          .onClick(() => {
            this.settings.boardDensity =
              this.settings.boardDensity === "compact" ? "cozy" : "compact";
            void this.persistSettings()
              .then(() => this.render())
              .catch((e: unknown) =>
                new Notice(String((e as Error)?.message ?? e))
              );
          })
      );
      menu.addItem((i) =>
        i
          .setTitle("重命名看板")
          .setIcon("pencil")
          .onClick(() =>
            new PromptModal(this.app, "重命名看板", board.name, (value) => {
              if (!value.trim()) return;
              void this.boards.renameBoard(board.path, value.trim()).then(() => {
                this.render();
                this.refreshTabTitle();
              });
            }).open()
          )
      );
      menu.addItem((i) =>
        i
          .setTitle("新建看板")
          .setIcon("plus")
          .onClick(() =>
            new NewBoardModal(this.app, this.boards, (path) => {
              this.resetBoardDom();
              this.boardPath = path;
              this.render();
              this.refreshTabTitle();
              this.app.workspace.trigger("layout-change");
            }).open()
          )
      );
      menu.addSeparator();
      menu.addItem((i) =>
        i
          .setTitle("删除看板")
          .setIcon("trash")
          .onClick(() => {
            new ConfirmModal(
              this.app,
              `删除看板「${board.name}」？`,
              "看板文件会从库中删除，卡片不会自动迁移。",
              () => {
                void this.boards.deleteBoard(board.path).then(() => {
                  this.resetBoardDom();
                  this.boardPath = "";
                  this.render();
                  this.refreshTabTitle();
                });
              }
            ).open();
          })
      );
      menu.showAtMouseEvent(evt);
    });
  }

  private promptAddColumn(board: Board): void {
    new PromptModal(this.app, "添加列", "", (value) => {
      const name = value.trim();
      if (!name) return;
      void this.boards
        .addColumn(board.path, name)
        .then(() => this.render())
        .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
    }).open();
  }

  /* ---------------- 列 ---------------- */

  private bindColumnReorder(): void {
    const wrap = this.colsEl;
    if (!wrap) return;
    wrap.addEventListener("dragover", (e) => {
      if (!this.columnDrag) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      this.markColumnDrop(this.columnDropInfo(e.clientX, e.clientY));
    });
    wrap.addEventListener("dragleave", (e) => {
      if (!this.columnDrag) return;
      const next = e.relatedTarget;
      if (next instanceof Node && wrap.contains(next)) return;
      this.clearColumnDropMarker();
    });
    wrap.addEventListener("drop", (e) => {
      const drag = this.columnDrag;
      if (!drag) return;
      e.preventDefault();
      const info = this.columnDropInfo(e.clientX, e.clientY);
      this.endColumnDrag();
      let target = info.index;
      if (info.mode === "insert" && drag.index < target) target--;
      if (target === drag.index) return;
      const board = this.getBoard();
      if (!board || board.path !== drag.path || board.system) return;
      void this.boards
        .reorderColumn(drag.path, drag.name, target)
        .then(() => this.render())
        .catch((err: unknown) => new Notice(String((err as Error)?.message ?? err)));
    });
  }

  private columnElements(): HTMLElement[] {
    return Array.from(
      this.colsEl?.querySelectorAll<HTMLElement>(".memoria-board-col") ?? []
    );
  }

  private columnDropInfo(clientX: number, clientY: number): ColumnDropInfo {
    const cols = this.columnElements();
    // 落在某一列的范围内时，按“拖到这一列”处理：向左拖就插到它前面，
    // 向右拖就插到它后面。这样相邻两列不需要精确卡到中线也能互换。
    const over = cols.findIndex((col) => {
      const r = col.getBoundingClientRect();
      return clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom;
    });
    if (over >= 0) return { index: over, mode: "swap" };
    for (let i = 0; i < cols.length; i++) {
      const r = cols[i].getBoundingClientRect();
      if (clientX < r.left + r.width / 2) return { index: i, mode: "insert" };
    }
    return { index: cols.length, mode: "insert" };
  }

  private markColumnDrop(info: ColumnDropInfo): void {
    const cols = this.columnElements();
    for (const col of cols) col.removeClass("is-column-drop-before", "is-column-drop-after");
    if (!cols.length || !this.columnDrag) return;
    if (info.mode === "swap") {
      if (info.index === this.columnDrag.index) return;
      if (info.index > this.columnDrag.index) cols[info.index].addClass("is-column-drop-after");
      else cols[info.index].addClass("is-column-drop-before");
      return;
    }
    if (info.index < cols.length) cols[info.index].addClass("is-column-drop-before");
    else cols[cols.length - 1].addClass("is-column-drop-after");
  }

  private clearColumnDropMarker(): void {
    for (const col of this.columnElements()) {
      col.removeClass("is-column-drop-before", "is-column-drop-after");
    }
  }

  private endColumnDrag(): void {
    this.columnDrag?.el.removeClass("is-column-dragging");
    this.columnDrag = null;
    this.clearColumnDropMarker();
  }

  private bindColumnDragHandle(head: HTMLElement, board: Board, col: BoardColumn): void {
    if (board.system) {
      head.draggable = false;
      head.removeClass("is-column-drag-handle");
      head.ondragstart = null;
      head.ondragend = null;
      return;
    }
    head.draggable = true;
    head.addClass("is-column-drag-handle");
    head.ondragstart = (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("button")) {
        e.preventDefault();
        return;
      }
      const el = head.parentElement as HTMLElement | null;
      const current = this.getBoard();
      const index = current?.columns.findIndex((c) => c.name === col.name) ?? -1;
      if (!el || !current || current.path !== board.path || current.system || index < 0) {
        e.preventDefault();
        return;
      }
      this.columnDrag = { path: current.path, name: col.name, index, el };
      e.dataTransfer?.setData("application/x-memoria-column", col.name);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      window.setTimeout(() => {
        if (this.columnDrag?.el === el) el.addClass("is-column-dragging");
      }, 0);
    };
    head.ondragend = () => this.endColumnDrag();
  }

  private isColumnCollapsed(board: Board, name: string): boolean {
    return (this.settings.boardCollapsed?.[board.path] ?? []).includes(name);
  }

  private async toggleColumnCollapsed(board: Board, name: string): Promise<void> {
    const all = this.settings.boardCollapsed ?? {};
    const current = new Set(all[board.path] ?? []);
    if (current.has(name)) current.delete(name);
    else current.add(name);
    all[board.path] = Array.from(current);
    this.settings.boardCollapsed = all;
    if (current.has(name) && this.composer?.column === name) this.composer.close();
    await this.persistSettings();
    this.render();
  }

  private columnSig(board: Board, col: BoardColumn, index: number): string {
    const parts = col.cards.map((card) =>
      [
        card.type,
        card.raw,
        card.checked ? "1" : "0",
        card.body.join("\u0001"),
        card.sourceTask ? `${card.sourceTask.memo.file}#${card.sourceTask.rawText}` : "",
        card.sourceMemo ? `${card.sourceMemo.file}#${card.sourceMemo.time}` : "",
      ].join("\u0002")
    );
    return [
      board.path,
      this.inboxView,
      String(index),
      col.name,
      board.doneColumn === col.name ? "D" : "",
      this.settings.boardDensity,
      this.isColumnCollapsed(board, col.name) ? "C" : "E",
      parts.join("\u0003"),
    ].join("\u0004");
  }

  private renderColumns(board: Board): void {
    const wrap = this.colsEl!;
    // 看板曾短暂为空时会插入空状态；恢复后必须清掉，避免和列同时出现
    for (const stale of Array.from(wrap.querySelectorAll(".memoria-board-empty"))) {
      stale.remove();
    }
    const names = new Set(board.columns.map((c) => c.name));
    for (const [name, ref] of Array.from(this.colRefs)) {
      if (names.has(name)) continue;
      if (this.composer?.column === name) this.composer.close();
      ref.el.remove();
      this.colRefs.delete(name);
    }

    this.ghostEl?.remove();
    board.columns.forEach((col, index) => {
      let ref = this.colRefs.get(col.name);
      if (!ref) {
        ref = this.createColumn(col.name);
        this.colRefs.set(col.name, ref);
      }
      const sig = this.columnSig(board, col, index);
      if (ref.sig !== sig) {
        this.rebuildColumn(board, col, ref);
        ref.sig = sig;
      }
      const current = wrap.children[index] ?? null;
      if (current !== ref.el) wrap.insertBefore(ref.el, current);
    });

    if (!board.columns.length) {
      const empty = wrap.createDiv({ cls: "memoria-board-empty" });
      empty.createDiv({ cls: "memoria-board-empty-title", text: "这块看板还没有列" });
      const btn = empty.createEl("button", { cls: "memoria-board-btn", text: "添加第一列" });
      btn.addEventListener("click", () => this.promptAddColumn(board));
    }

    // 自建看板：末尾留一个「添加列」占位，不用再翻菜单
    if (!board.system) {
      if (!this.ghostEl) {
        this.ghostEl = wrap.createEl("button", {
          cls: "memoria-board-ghost",
          attr: { type: "button" },
        });
        setIcon(this.ghostEl.createSpan({ cls: "memoria-board-ghost-icon" }), "plus");
        this.ghostEl.createSpan({ text: "添加列" });
      }
      this.ghostEl.onclick = () => this.promptAddColumn(board);
      wrap.appendChild(this.ghostEl);
    } else {
      this.ghostEl = null;
    }
  }

  private createColumn(name: string): ColumnRefs {
    const el = this.colsEl!.createDiv({ cls: "memoria-board-col" });
    el.dataset.column = name;
    const head = el.createDiv({ cls: "memoria-board-col-head" });
    const cards = el.createDiv({ cls: "memoria-board-cards" });
    const foot = el.createDiv({ cls: "memoria-board-col-foot" });
    const ref: ColumnRefs = { el, head, cards, foot, sig: "" };
    this.bindColumnDrop(ref);
    return ref;
  }

  private rebuildColumn(
    board: Board,
    col: BoardColumn,
    ref: ColumnRefs
  ): void {
    const scrollTop = ref.cards.scrollTop;

    // 快捷输入框是常驻节点：先摘下来，重画完再原样放回去
    const composer = this.composer?.column === col.name ? this.composer : null;
    const input = composer?.input ?? null;
    const hadFocus = !!input && input.contains(activeDocument.activeElement);
    const caret = input?.selectionStart ?? null;
    composer?.el.remove();

    const collapsed = this.isColumnCollapsed(board, col.name);
    ref.el.toggleClass("is-collapsed", collapsed);
    if (collapsed) {
      if (this.composer?.column === col.name) this.composer.close();
      ref.el.removeClass("has-composer");
      ref.head.empty();
      const rail = ref.head.createEl("button", {
        cls: "memoria-board-col-rail",
        attr: { type: "button", "aria-label": `展开列：${col.name}`, title: `展开列：${col.name}` },
      });
      const top = rail.createDiv({ cls: "memoria-board-col-rail-top" });
      setIcon(top.createSpan({ cls: "memoria-board-col-rail-icon" }), "chevrons-right");
      rail.createSpan({ cls: "memoria-board-col-rail-name", text: col.name });
      rail.createSpan({
        cls: "memoria-board-col-rail-count",
        text: String(col.cards.length),
      });
      rail.addEventListener("click", () => {
        void this.toggleColumnCollapsed(board, col.name);
      });
      ref.cards.empty();
      ref.cards.addClass("memoria-hidden");
      ref.foot.empty();
      ref.foot.addClass("memoria-hidden");
      return;
    }
    ref.cards.removeClass("memoria-hidden");

    this.buildColumnHead(ref.head, board, col);
    ref.cards.empty();
    col.cards.forEach((card, i) => this.renderCard(ref.cards, board, col.name, card, i));
    if (!col.cards.length) {
      ref.cards.createDiv({
        cls: "memoria-board-col-empty",
        text: this.emptyColumnText(board, col),
      });
    }
    this.buildColumnFoot(ref.foot, board, col);
    ref.cards.scrollTop = scrollTop;

    if (composer) {
      ref.el.insertBefore(composer.el, ref.foot);
      ref.el.addClass("has-composer");
      if (hadFocus && input) {
        input.focus();
        if (caret != null) input.setSelectionRange(caret, caret);
      }
    } else {
      ref.el.removeClass("has-composer");
    }
  }

  private emptyColumnText(board: Board, col: BoardColumn): string {
    if (board.system) {
      if (this.inboxView === "today") return "今天还没有记录";
      if (this.inboxView === "week") return "本周还没有记录";
      if (this.inboxView === "starred") return "还没有收藏的笔记";
      if (col.name === INBOX_DONE_COLUMN) return "卡片里的任务全部完成后会出现在这里";
      return "没有待办任务";
    }
    if (getDoneColumnName(board) === col.name) return "卡片里的任务全部完成后会移到这里";
    return "把卡片拖到这里，或在下方添加";
  }

  private buildColumnHead(head: HTMLElement, board: Board, col: BoardColumn): void {
    head.empty();
    this.bindColumnDragHandle(head, board, col);
    head.createSpan({ cls: "memoria-board-col-name", text: col.name });
    head.createSpan({ cls: "memoria-board-col-count", text: String(col.cards.length) });
    if (getDoneColumnName(board) === col.name) {
      head.createSpan({
        cls: "memoria-board-done-tag",
        text: board.system ? "全部" : "完成列",
      });
    }
    const canAdd = this.canAddToColumn(board, col);
    const canCollapse = board.columns.length > 1;
    if (!canAdd && !canCollapse && board.system) return;
    const actions = head.createDiv({ cls: "memoria-board-col-actions" });
    if (canCollapse) {
      const collapseBtn = actions.createEl("button", {
        cls: "memoria-board-col-collapse",
        attr: { type: "button", "aria-label": "折叠列", title: "折叠列" },
      });
      setIcon(collapseBtn, "chevrons-left");
      collapseBtn.addEventListener("click", () => {
        void this.toggleColumnCollapsed(board, col.name);
      });
    }
    if (canAdd) {
      const addBtn = actions.createEl("button", {
        cls: "memoria-board-col-add",
        attr: {
          type: "button",
          "aria-label":
            board.system && this.inboxView !== "todo"
              ? "添加任务或笔记"
              : "添加卡片",
          title:
            board.system && this.inboxView !== "todo"
              ? "添加任务或笔记"
              : "添加卡片",
        },
      });
      setIcon(addBtn, "plus");
      addBtn.addEventListener("click", () => {
        const type =
          board.system && this.inboxView === "todo" ? "task" : "note";
        this.openComposer(col.name, type);
      });
    }
    const showColumnMenu =
      !board.system ||
      (col.name === INBOX_DONE_COLUMN && col.cards.length > 0);
    if (showColumnMenu) {
      const menuBtn = actions.createEl("button", {
        cls: "memoria-board-col-menu",
        attr: { type: "button", "aria-label": "列操作", title: "列操作" },
      });
      setIcon(menuBtn, "more-horizontal");
      menuBtn.addEventListener("click", (evt) => this.showColumnMenu(evt, board, col.name));
    }
  }

  private buildColumnFoot(foot: HTMLElement, board: Board, col: BoardColumn): void {
    foot.empty();
    if (!this.canAddToColumn(board, col)) {
      foot.addClass("memoria-hidden");
      return;
    }
    foot.removeClass("memoria-hidden");
    const type = board.system && this.inboxView === "todo" ? "task" : "note";
    const label = board.system
      ? type === "task"
        ? "添加任务"
        : "添加笔记"
      : "添加卡片";
    const btn = foot.createEl("button", {
      cls: "memoria-board-col-addrow",
      attr: { type: "button" },
    });
    setIcon(btn.createSpan({ cls: "memoria-board-col-addrow-icon" }), "plus");
    btn.createSpan({ text: label });
    btn.addEventListener("click", () => this.openComposer(col.name, type));
  }

  private canAddToColumn(board: Board, col: BoardColumn): boolean {
    if (!board.system) return true;
    // 默认收件箱的「已完成」是只读镜像，不能直接往里加
    if (col.name === INBOX_DONE_COLUMN) return false;
    // 收藏只是筛选结果，不允许在这里新建任务或笔记
    if (this.inboxView === "starred") return false;
    return true;
  }

  private showColumnMenu(evt: MouseEvent, board: Board, column: string): void {
    const menu = new Menu();
    const col = board.columns.find((c) => c.name === column);
    const isDoneColumn = getDoneColumnName(board) === column;
    const doneCount = isDoneColumn ? col?.cards.length ?? 0 : 0;

    if (isDoneColumn && doneCount > 0) {
      menu.addItem((i) =>
        i
          .setTitle(`归档完成卡 (${doneCount})`)
          .setIcon("archive")
          .onClick(() => this.confirmArchiveAllDone(board, column, doneCount))
      );
      menu.addItem((i) =>
        i
          .setTitle(`删除完成卡 (${doneCount})`)
          .setIcon("trash-2")
          .onClick(() => this.confirmDeleteAllDone(board, column, doneCount))
      );
      if (!board.system) menu.addSeparator();
    }

    if (board.system) {
      menu.showAtMouseEvent(evt);
      return;
    }

    menu.addItem((i) =>
      i
        .setTitle("重命名")
        .setIcon("pencil")
        .onClick(() =>
          new PromptModal(this.app, "重命名", column, (value) => {
            if (!value.trim()) return;
            void this.boards
              .renameColumn(board.path, column, value.trim())
              .then(() => this.render())
              .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
          }).open()
        )
    );
    menu.addItem((i) =>
      i
        .setTitle(board.doneColumn === column ? "取消完成列" : "设为完成列")
        .setIcon("check-check")
        .onClick(() => {
          void this.boards
            .setDoneColumn(board.path, board.doneColumn === column ? null : column)
            .then(() => this.render());
        })
    );
    menu.addSeparator();
    menu.addItem((i) =>
      i
        .setTitle("删除列")
        .setIcon("trash")
        .onClick(() => {
          new ConfirmModal(
            this.app,
            `删除列「${column}」？`,
            "列里的卡片会移到相邻列，不会丢失。",
            () => {
              void this.boards
                .deleteColumn(board.path, column)
                .then(() => this.render())
                .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
            }
          ).open();
        })
    );
    menu.showAtMouseEvent(evt);
  }

  /* ---------------- 拖拽 ---------------- */

  private bindColumnDrop(ref: ColumnRefs): void {
    const el = ref.el;
    el.addEventListener("dragover", (e) => {
      if (el.hasClass("is-collapsed")) return;
      const drag = this.drag;
      if (!drag || !e.dataTransfer) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      el.addClass("is-drop-target");
      const column = ref.el.dataset.column ?? "";
      // 默认收件箱同列内排序需要插入线；跨列（待办 ↔ 已完成）仍只表示勾选 / 取消
      if (!drag.system || drag.from === column) {
        this.showDropLine(ref, this.dropIndex(ref, e.clientY));
      }
    });
    el.addEventListener("dragleave", (e) => {
      const next = e.relatedTarget;
      if (next instanceof Node && el.contains(next)) return;
      el.removeClass("is-drop-target");
      if (this.dropLine?.parentElement === ref.cards) this.hideDropLine();
    });
    el.addEventListener("drop", (e) => {
      if (el.hasClass("is-collapsed")) return;
      e.preventDefault();
      el.removeClass("is-drop-target");
      const drag = this.drag;
      const toIndex = this.dropIndex(ref, e.clientY);
      this.hideDropLine();
      this.clearDragGhost();
      if (!drag) return;
      const board = this.getBoard();
      if (!board || board.path !== drag.path) return;
      const column = ref.el.dataset.column ?? "";

      if (board.system) {
        const sourceCards =
          this.buildInboxBoard().columns.find((c) => c.name === drag.from)?.cards ?? [];
        const source = sourceCards[drag.index];
        if (!source?.sourceTask) return;

        // 同一列内拖拽 = 手动排序，落盘到设置，下一轮渲染按这个顺序铺
        if (drag.from === column) {
          let targetIndex = toIndex;
          if (drag.index < targetIndex) targetIndex--;
          const next = [...sourceCards];
          next.splice(drag.index, 1);
          next.splice(Math.max(0, Math.min(targetIndex, next.length)), 0, source);
          void this.saveInboxOrder(column, next)
            .then(() => this.render())
            .catch((err: unknown) =>
              new Notice(String((err as Error)?.message ?? err))
            );
          return;
        }

        const targetDone = column === INBOX_DONE_COLUMN;
        if (source.checked !== targetDone) {
          void this.memos
            .setTaskChecked(source.sourceTask.memo, source.raw, targetDone)
            .then(() => this.render())
            .catch((err: unknown) => new Notice(String((err as Error)?.message ?? err)));
        }
        return;
      }

      let targetIndex = toIndex;
      if (drag.from === column && drag.index < toIndex) targetIndex--;
      void this.boards
        .moveCard(board.path, drag.from, drag.index, column, targetIndex)
        .catch((err: unknown) => new Notice(String((err as Error)?.message ?? err)));
    });
  }

  private dropIndex(ref: ColumnRefs, clientY: number): number {
    const cards = Array.from(ref.cards.querySelectorAll<HTMLElement>(".memoria-board-card"));
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      if (clientY < r.top + r.height / 2) return i;
    }
    return cards.length;
  }

  /** 插入线用绝对定位，不占布局高度，避免拖拽过程中卡片上下抖动 */
  private showDropLine(ref: ColumnRefs, index: number): void {
    if (!this.dropLine) {
      this.dropLine = activeDocument.createElement("div");
      this.dropLine.className = "memoria-board-dropline";
    }
    const cards = Array.from(ref.cards.querySelectorAll<HTMLElement>(".memoria-board-card"));
    const box = ref.cards.getBoundingClientRect();
    let y: number;
    if (index < cards.length) y = cards[index].getBoundingClientRect().top - 4;
    else if (cards.length) y = cards[cards.length - 1].getBoundingClientRect().bottom + 4;
    else y = box.top + 4;
    const top = y - box.top + ref.cards.scrollTop;
    if (this.dropLine.parentElement !== ref.cards) ref.cards.appendChild(this.dropLine);
    this.dropLine.style.top = `${Math.round(top)}px`;
  }

  private hideDropLine(): void {
    this.dropLine?.remove();
  }

  private clearDragGhost(): void {
    if (this.dragGhostMove) {
      const doc = this.dragGhost?.ownerDocument;
      doc?.removeEventListener("dragover", this.dragGhostMove, true);
      this.dragGhostSource?.removeEventListener("drag", this.dragGhostMove);
      this.dragGhostMove = null;
    }
    this.dragGhostSource = null;
    this.dragGhost?.remove();
    this.dragGhost = null;
    this.dragGhostLayer?.remove();
    this.dragGhostLayer = null;
  }

  private endDrag(): void {
    this.drag = null;
    this.clearDragGhost();
    this.hideDropLine();
    for (const ref of this.colRefs.values()) ref.el.removeClass("is-drop-target");
  }

  /* ---------------- 快捷添加 ---------------- */

  private async saveImageFile(file: File): Promise<string> {
    const ext = (file.name.split(".").pop() || "png").toLowerCase();
    return this.memos.saveImageAttachment(await file.arrayBuffer(), ext);
  }

  private openComposer(column: string, type: "task" | "note" = "task"): void {
    const ref = this.colRefs.get(column);
    if (!ref) return;
    if (this.composer) {
      if (this.composer.column === column && this.composer.type === type) {
        this.composer.input.focus();
        return;
      }
      this.composer.close();
    }
    const board = this.getBoard();
    if (!board) return;

    const el = ref.el.createDiv({ cls: "memoria-board-composer" });
    const quick = el.createDiv({ cls: "memoria-board-quickadd" });
    const boardFile =
      (this.app.vault.getAbstractFileByPath(board.path) as TFile | null) ??
      this.app.workspace.getActiveFile();
    let liveInput: LiveMarkdownInput | null = null;
    const input = new LiveMarkdownInput({
      app: this.app,
      parent: quick,
      file: boardFile ?? null,
      placeholder: board.system
        ? type === "note"
          ? "添加笔记，支持 Markdown"
          : "添加任务，支持 Markdown"
        : "添加卡片，支持 Markdown",
      className: "memoria-board-quickadd-input",
      onResize: () => liveInput?.autoSize(210),
    });
    liveInput = input;
    const autosizeQuickAdd = () => {
      input.autoSize(210);
    };
    const tools = quick.createDiv({ cls: "memoria-board-quickadd-tools" });
    const addTool = (
      icon: string,
      label: string,
      onClick: (evt: MouseEvent, anchor: HTMLElement) => void
    ) => {
      const button = tools.createEl("button", {
        cls: "memoria-board-quickadd-btn",
        attr: { type: "button", "aria-label": label, title: label },
      });
      setIcon(button.createSpan({ cls: "memoria-board-quickadd-icon" }), icon);
      button.addEventListener("click", (evt) => {
        evt.stopPropagation();
        onClick(evt, button);
      });
      return button;
    };
    const insertAtCursor = (text: string) => {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      // 同主页输入框：先聚焦，原生标签候选框才会锚在光标处。
      input.focus();
      input.setSelectionRange(start, end);
      input.replaceRange(start, end, text);
      autosizeQuickAdd();
    };
    const insertList = (prefix: string, ordered: boolean) => {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const before = input.value.slice(0, start);
      const atLineStart = start === 0 || before.endsWith("\n");
      if (start !== end) {
        const selected = input.value.slice(start, end);
        const wrapped = selected
          .split("\n")
          .map((line, index) => (ordered ? `${index + 1}. ${line}` : `${prefix}${line}`))
          .join("\n");
        input.replaceRange(start, end, `${atLineStart ? "" : "\n"}${wrapped}`);
        autosizeQuickAdd();
        input.focus();
        return;
      }
      insertAtCursor(atLineStart ? prefix : `\n${prefix}`);
    };

    const hashBtn = addTool("hash", "插入标签", () => insertAtCursor("#"));
    const insertSavedImage = (path: string) => {
      insertImageReference(input, path);
      autosizeQuickAdd();
      input.focus();
    };
    const importImages = async (files: File[]) => {
      for (const file of files) {
        try {
          insertSavedImage(await this.saveImageFile(file));
        } catch (err) {
          console.error("[Memoria] Failed to add board image:", err);
          new Notice(String((err as Error)?.message ?? err));
        }
      }
    };
    const imageBtn = addTool("image", "插入图片", () => {
      pickImageFiles((files) => void importImages(files));
    });
    const listBtn = addTool("list", "无序列表", () => insertList("- ", false));
    const orderedBtn = addTool("list-ordered", "有序列表", () =>
      insertList("1. ", true)
    );
    const taskBtn = addTool("square-check", "插入任务列表", () =>
      insertList("- [ ] ", false)
    );
    const tableBtn = addTool("table", "插入表格", () =>
      insertAtCursor("\n| 列1 | 列2 |\n| --- | --- |\n|  |  |\n")
    );
    input.addEventListener("input", () => {
      autosizeQuickAdd();
    });
    input.addEventListener("paste", (e) => {
      const files = imageFilesFromData(e.clipboardData, true);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      void importImages(files);
    });
    input.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    input.addEventListener("drop", (e) => {
      const files = imageFilesFromData(e.dataTransfer, false);
      if (!files.length) return;
      e.preventDefault();
      void importImages(files);
    });

    let due: string | null = null;
    let dueTime: string | null = null;
    let reminder: string | null = null;
    let repeat: string | null = null;
    let priority: BoardPriority = "none";

    const dueBtn = tools.createEl("button", {
      cls: "memoria-board-quickadd-btn",
      attr: { type: "button", "aria-label": "设置日期", title: "设置日期" },
    });
    const paintDue = () => {
      dueBtn.empty();
      setIcon(dueBtn.createSpan({ cls: "memoria-board-quickadd-icon" }), "calendar");
      if (due) {
        dueBtn.createSpan({
          cls: "memoria-board-quickadd-date",
          text: formatDueDay(due),
        });
      }
      dueBtn.toggleClass("is-set", Boolean(due));
    };
    paintDue();
    dueBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      openDuePicker({
        anchor: dueBtn,
        initial: { date: due, time: dueTime, reminder, repeat },
        dueDays: new Set(),
        onApply: (value) => {
          due = value?.date ?? null;
          dueTime = value?.time ?? null;
          reminder = value?.reminder ?? null;
          repeat = value?.repeat ?? null;
          paintDue();
          input.focus();
        },
      });
    });

    const priorityBtn = tools.createEl("button", {
      cls: "memoria-board-quickadd-btn",
      attr: { type: "button", "aria-label": "设置优先级", title: "设置优先级" },
    });
    const paintPriority = () => {
      priorityBtn.empty();
      setIcon(priorityBtn.createSpan({ cls: "memoria-board-quickadd-icon" }), "flag");
      priorityBtn.className = "memoria-board-quickadd-btn";
      if (priority !== "none") priorityBtn.addClass(`is-${priority}`);
      priorityBtn.setAttribute(
        "aria-label",
        priority === "none" ? "设置优先级" : `优先级：${priority}`
      );
    };
    paintPriority();
    priorityBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      openPriorityPicker(priorityBtn, priority, (value) => {
        priority = value;
        paintPriority();
        input.focus();
      });
    });

    // 统一工具栏顺序：标签、图片、列表、序号、任务、优先级、表格、日期
    tools.append(
      hashBtn,
      imageBtn,
      listBtn,
      orderedBtn,
      taskBtn,
      priorityBtn,
      tableBtn,
      dueBtn
    );

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      activeDocument.removeEventListener("pointerdown", onPointerDown, true);
      activeDocument.removeEventListener("keydown", onKeyDown, true);
      closeAllPopovers();
      el.remove();
      ref.el.removeClass("has-composer");
      if (this.composer?.el === el) this.composer = null;
    };
    const onPointerDown = (evt: PointerEvent) => {
      const target = evt.target instanceof Element ? evt.target : null;
      if (
        target &&
        (el.contains(target) || target.closest(".memoria-popover"))
      ) {
        return;
      }
      // 有内容时留着，用户可能只是想点别处；空输入框点外面直接收起
      if (!input.value.trim()) close();
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key !== "Escape") return;
      const active = activeDocument.activeElement;
      if (!active || !input.contains(active)) return;
      evt.preventDefault();
      evt.stopPropagation();
      close();
    };
    activeDocument.addEventListener("pointerdown", onPointerDown, true);
    activeDocument.addEventListener("keydown", onKeyDown, true);

    const save = () => {
      const contentLines = input.value.replace(/\r\n/g, "\n").split("\n");
      const firstContent = contentLines.findIndex((line) => line.trim().length > 0);
      if (firstContent < 0) {
        close();
        return;
      }
      // 一个输入框就是一整张卡：第一行作为卡片内容，其余行作为正文。
      // 自定义看板不再把「只有任务列表」的输入拆成任务卡——卡内任务
      // 必须继续以 Markdown checkbox 的形式直接显示在卡片上。
      const content = contentLines
        .slice(firstContent)
        .map((line) => line.replace(/\s+$/, ""));
      const firstLine = content[0]?.trim() ?? "";
      if (!firstLine) {
        close();
        return;
      }
      const current = this.getBoard();
      if (!current) return;
      const firstIsTask = /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\](?:\s+|$)/.test(
        firstLine
      );
      // 自定义看板：第一行就是任务列表时没有单独的标题，整段都放正文，
      // 这样纯任务卡也能在折叠状态直接看到 checkbox，不再变成“任务卡”。
      const title = !current.system && firstIsTask ? "" : firstLine;
      const body =
        !current.system && firstIsTask
          ? content
          : content.slice(1);
      // 自定义看板：日期不写进正文，统一保存为卡片级时间；
      // 系统收件箱仍沿用原来的任务日期 token。
      const cardDueMeta =
        !current.system && due
          ? {
              due,
              dueTime,
              reminder: reminder ?? (dueTime ? "准时" : null),
              repeat,
            }
          : {};
      const token =
        current.system && due
          ? formatDueToken(due, dueTime, null, reminder, repeat)
          : "";
      const raw = withBoardPriority(
        [title, token].filter(Boolean).join(" ").trim(),
        priority
      );
      // 笔记卡正文不再写入日期：卡片时间由 boardCard.due 承载。
      const noteBody =
        current.system && type === "note"
          ? applyComposerMetaToBody(body, token, priority)
          : body;
      const noteBodyHasTask = noteBody.some((line) =>
        /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+/.test(line)
      );
      // 系统收件箱没有 memo 级日期字段：纯笔记的日期放在首行 token，
      // memoCard 会解析成卡片日期胶囊并从展示文本里去掉；正文有任务时
      // 日期仍写到最后一个任务行。
      const noteHead =
        current.system && type === "note" && due && !noteBodyHasTask
          ? `${firstLine} ${token}`.trim()
          : firstLine;
      const op = current.system
        ? type === "note"
          ? this.memos.addMemo([noteHead, ...noteBody].join("\n"))
          : this.memos.addMemo(
              [
                firstIsTask ? raw : `- [ ] ${raw}`,
                ...body.map((line) => (line.trim() ? `  ${line}` : "")),
              ].join("\n")
            )
        : this.boards.addCard(
            current.path,
            column,
            "note",
            raw,
            noteBody,
            cardDueMeta
          );
      void op
        .then(() => {
          // 连续录入：清空输入框但保持打开
          input.value = "";
          autosizeQuickAdd();
          due = null;
          dueTime = null;
          reminder = null;
          repeat = null;
          priority = "none";
          paintDue();
          paintPriority();
          this.render();
          if (!closed) input.focus();
        })
        .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        // Shift+Enter 在同一个 Markdown 输入框里换行
        if (e.shiftKey) return;
        e.preventDefault();
        save();
      }
    });

    ref.el.insertBefore(el, ref.foot);
    ref.el.addClass("has-composer");
    this.composer = { column, type, el, input, close };
    input.focus();
    el.scrollIntoView({ block: "nearest" });
  }

  /* ---------------- 卡片 ---------------- */

  private deleteCard(board: Board, column: string, card: BoardCard): void {
    const op = card.sourceTask
      ? this.memos.deleteTask(card.sourceTask.memo, card.raw)
      : card.sourceMemo
        ? this.memos.deleteMemo(card.sourceMemo)
        : board.system
          ? null
          : this.boards.deleteCardByRef(board.path, column, card);
    if (!op) return;
    void op
      .then(() => {
        new Notice("已删除");
        this.render();
      })
      .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
  }

  private canArchiveCard(board: Board, card: BoardCard): boolean {
    if (board.system) return !!card.sourceMemo && cardIsComplete(card);
    // 自定义看板里笔记卡始终可归档；任务卡只有完成后才可归档。
    return card.type === "note" || cardIsComplete(card);
  }

  private showCardMenu(
    evt: MouseEvent,
    board: Board,
    column: string,
    card: BoardCard
  ): void {
    const canArchive = this.canArchiveCard(board, card);
    showCardMenu(evt, {
      destructive: [
        ...(canArchive
          ? [
              {
                title: t("board.archiveCard"),
                icon: "archive",
                onClick: () => this.archiveCard(board, column, card),
              },
            ]
          : []),
        {
          title: t("board.deleteCard"),
          icon: "trash-2",
          onClick: () => this.confirmDeleteCard(board, column, card),
        },
      ],
    });
  }

  private confirmDeleteCard(
    board: Board,
    column: string,
    card: BoardCard
  ): void {
    // 收件箱卡片对应整条 memo，误点会连带删掉里面的所有任务；先确认。
    if (card.sourceMemo) {
      new ConfirmModal(
        this.app,
        "删除这张卡片？",
        "会删除这条 Memoria memo，包括里面的所有任务和正文。",
        () => this.deleteCard(board, column, card)
      ).open();
      return;
    }
    this.deleteCard(board, column, card);
  }

  private archiveCard(board: Board, column: string, card: BoardCard): void {
    if (board.system) {
      if (!card.sourceMemo) return;
      const key = inboxMemoKey(card.sourceMemo);
      const keys = this.settings.inboxArchivedKeys ?? [];
      if (!keys.includes(key)) {
        this.settings.inboxArchivedKeys = [...keys, key];
        void this.persistSettings()
          .then(() => {
            new Notice("已归档，可在全部笔记 / 历史中查看");
            this.render();
          })
          .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
      }
      return;
    }
    void this.boards
      .archiveCardByRef(board.path, column, card)
      .then(() => {
        new Notice("已归档，可在全部笔记 / 历史中查看");
        this.render();
      })
      .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
  }

  private confirmArchiveAllDone(
    board: Board,
    column: string,
    count: number
  ): void {
    new ConfirmModal(
      this.app,
      `归档完成卡？`,
      `共 ${count} 张卡片。归档后不再显示在看板，但仍可在全部笔记 / 历史中查看。`,
      () => void this.archiveAllDone(board, column),
      "归档",
      false
    ).open();
  }

  private async archiveAllDone(board: Board, column: string): Promise<void> {
    if (board.system) {
      const cards =
        board.columns.find((c) => c.name === column)?.cards ?? [];
      const keys = new Set(this.settings.inboxArchivedKeys ?? []);
      for (const card of cards) {
        if (card.sourceMemo) keys.add(inboxMemoKey(card.sourceMemo));
      }
      this.settings.inboxArchivedKeys = [...keys];
      await this.persistSettings();
      new Notice(`已归档 ${cards.length} 张完成卡片`);
      this.render();
      return;
    }
    try {
      const count = await this.boards.archiveColumnCards(board.path, column);
      new Notice(`已归档 ${count} 张完成卡片`);
      this.render();
    } catch (e) {
      new Notice(String((e as Error)?.message ?? e));
    }
  }

  private confirmDeleteAllDone(
    board: Board,
    column: string,
    count: number
  ): void {
    const detail = board.system
      ? `共 ${count} 张卡片。会删除它们对应的 Memoria memo 及正文，无法恢复。`
      : `共 ${count} 张卡片。会从看板文件中永久删除，无法恢复。`;
    new ConfirmModal(
      this.app,
      "删除完成卡？",
      detail,
      () => void this.deleteAllDone(board, column)
    ).open();
  }

  private async deleteAllDone(board: Board, column: string): Promise<void> {
    if (board.system) {
      const cards =
        board.columns.find((c) => c.name === column)?.cards ?? [];
      let count = 0;
      try {
        for (const card of cards) {
          if (!card.sourceMemo) continue;
          await this.memos.deleteMemo(card.sourceMemo);
          count++;
        }
        new Notice(`已删除 ${count} 张完成卡片`);
        this.render();
      } catch (e) {
        new Notice(String((e as Error)?.message ?? e));
        this.render();
      }
      return;
    }
    try {
      const count = await this.boards.deleteColumnCards(board.path, column);
      new Notice(`已删除 ${count} 张完成卡片`);
      this.render();
    } catch (e) {
      new Notice(String((e as Error)?.message ?? e));
    }
  }

  private renderCard(
    parent: HTMLElement,
    board: Board,
    column: string,
    card: BoardCard,
    index: number
  ): void {
    const el = parent.createDiv({ cls: `memoria-board-card is-${card.type}` });
    if (cardIsComplete(card)) el.addClass("is-done");
    const parsed = parseBoardPriority(card.raw);
    const meta = parseTaskRaw(parsed.raw);
    const rawTitle =
      card.type === "task" ? stripDueMarkers(parsed.raw).trim() : parsed.raw;
    const title = stripMemoTags(rawTitle, RESERVED_TAGS).text.trim();
    const labelId = nextBoardCardLabelId("card");

    el.tabIndex = 0;
    el.setAttribute("role", "button");
    // 不设 aria-label：Obsidian 会把 aria-label 变成鼠标悬浮时的黑色提示。
    // 用 aria-labelledby 指向卡片正文，保留无障碍名称，但不触发该提示。
    el.setAttribute("aria-labelledby", labelId);

    const open = () => {
      if (card.sourceTask) {
        this.openInboxTaskModal(card.sourceTask);
        return;
      }
      if (card.sourceMemo) {
        this.openMemoNoteModal(column, card.sourceMemo);
        return;
      }
      this.openCardModal(column, card, card.type);
    };

    const draggable = !board.system;
    el.draggable = draggable;
    if (draggable) {
      el.addEventListener("dragstart", (e) => {
        this.drag = {
          path: board.path,
          from: column,
          index,
          system: Boolean(board.system),
        };
        e.dataTransfer?.setData("text/plain", JSON.stringify(this.drag));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";

        // 原生拖拽影像会被系统再压成半透明，改成页面内浮动克隆；克隆只保留卡片高亮边框。
        const rect = el.getBoundingClientRect();
        const ghost = el.cloneNode(true) as HTMLElement;
        ghost.addClass("memoria-board-drag-ghost");
        ghost.setAttribute("aria-hidden", "true");
        ghost.style.width = `${rect.width}px`;
        ghost.style.height = `${rect.height}px`;
        ghost.style.left = `${rect.left}px`;
        ghost.style.top = `${rect.top}px`;
        const ownerDoc = el.ownerDocument;
        const win = ownerDoc.defaultView ?? window;

        this.clearDragGhost();
        const layer = ownerDoc.createElement("div");
        layer.className = "memoria-board-drag-layer memoria-board-root";
        ownerDoc.body.appendChild(layer);
        layer.appendChild(ghost);
        this.dragGhostLayer = layer;
        this.dragGhost = ghost;
        this.dragGhostSource = el;

        const offsetX = e.clientX - rect.left;
        const offsetY = e.clientY - rect.top;
        const moveGhost = (event: DragEvent) => {
          if (!this.dragGhost) return;
          const maxLeft = Math.max(0, win.innerWidth - rect.width);
          const maxTop = Math.max(0, win.innerHeight - rect.height);
          const left = Math.max(0, Math.min(maxLeft, event.clientX - offsetX));
          const top = Math.max(0, Math.min(maxTop, event.clientY - offsetY));
          this.dragGhost.style.left = `${left}px`;
          this.dragGhost.style.top = `${top}px`;
        };
        this.dragGhostMove = moveGhost;
        ownerDoc.addEventListener("dragover", moveGhost, true);
        el.addEventListener("drag", moveGhost);

        const blank = ownerDoc.createElement("canvas");
        blank.width = 1;
        blank.height = 1;
        e.dataTransfer?.setDragImage(blank, 0, 0);

        el.addClass("is-dragging");
      });
      el.addEventListener("dragend", () => {
        el.removeClass("is-dragging");
        this.endDrag();
      });
    }
    el.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      // Markdown 里的链接 / 任务复选框 / 按钮不要触发「打开卡片」
      if (e.defaultPrevented || target?.closest("a, button, input")) return;
      open();
    });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target !== el) return;
      e.preventDefault();
      open();
    });

    const top = el.createDiv({ cls: "memoria-board-card-top" });
    if (card.sourceTask || card.sourceMemo || !board.system) {
      const menuBtn = el.createEl("button", {
        cls: "memoria-board-card-menu",
        attr: { type: "button", "aria-label": "卡片操作" },
      });
      setIcon(menuBtn, "more-horizontal");
      menuBtn.draggable = false;
      menuBtn.tabIndex = -1;
      menuBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showCardMenu(e, board, column, card);
      });
    }
    // 自定义看板不再按“任务卡”渲染新的卡片：新卡的任务都写在正文里。
    // 旧版任务卡没有正文清单，保留一个折叠状态就能点的完成框，避免必须展开编辑。
    const legacyTaskCheck =
      card.type === "task" &&
      (board.system ||
        !card.body.some((line) =>
          /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\](?:\s+|$)/.test(line)
        ));
    if (legacyTaskCheck) {
      const box = top.createEl("input", {
        type: "checkbox",
        cls: "memoria-board-card-check",
        attr: { "aria-label": "完成" },
      });
      box.checked = card.checked;
      box.addEventListener("click", (e) => e.stopPropagation());
      box.addEventListener("change", () => {
        const op = card.sourceTask
          ? this.memos.setTaskChecked(card.sourceTask.memo, card.raw, box.checked)
          : this.boards.setCardCheckedByRef(board.path, column, card, box.checked);
        void op.catch((e: unknown) => {
          box.checked = !box.checked;
          new Notice(String((e as Error)?.message ?? e));
        });
      });
    }
    if (parsed.priority !== "none") {
      const flag = top.createSpan({
        cls: `memoria-board-card-priority is-${parsed.priority}`,
        attr: {
          "aria-label":
            PRIORITY_OPTIONS.find((p) => p.value === parsed.priority)?.label ?? "",
        },
      });
      setIcon(flag, "flag");
    }
    // 卡片内容用 Markdown 渲染：标题和正文在数据里仍分开存储，
    // 展示时拼成一块，和 Kanban 插件的阅读体验保持一致。
    const content = top.createDiv({
      cls: "memoria-board-card-title memoria-card-body markdown-rendered",
    });
    content.id = labelId;
    const compactBtn =
      this.settings.boardDensity === "compact"
        ? el.createEl("button", {
            cls: "memoria-board-card-expand memoria-hidden",
            attr: { type: "button" },
          })
        : null;
    if (compactBtn) {
      compactBtn.setText("展开全部");
      compactBtn.draggable = false;
      compactBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const expanded = !el.hasClass("is-card-expanded");
        el.toggleClass("is-card-expanded", expanded);
        compactBtn.setText(expanded ? "收起" : "展开全部");
      });
    }
    const bodyLines = dedentBodyLines(card.body);
    const markdown = bodyLines.length
      ? `${title}\n\n${bodyLines.join("\n")}`
      : title;
    if (markdown.trim()) {
      void MarkdownRenderer.render(
        this.app,
        markdown,
        content,
        board.path,
        this
      ).then(() => {
        // 看板卡片里的图片也支持单击看大图、滚轮缩放；
        // 图片自身的 click 会在 helper 里 stopPropagation，不触发卡片编辑。
        const { images } = extractImages(this.app, markdown, board.path);
        bindInlineImageZoom(content, images);
        this.bindCardChecklistToggle(content, board, column, card);
        if (compactBtn) this.syncBoardCardExpand(compactBtn, el, content);
      }).catch((e: unknown) => {
        console.error("[Memoria] Failed to render board card markdown:", e);
        content.setText(title);
      });
    }

    const cardDue =
      card.due ||
      (card.type === "task" ? meta.due : null);
    const cardReminder =
      card.reminder ??
      (card.dueTime ? "准时" : null) ??
      (card.type === "task" ? meta.reminder : null);
    const cardRepeat =
      card.repeat ?? (card.type === "task" ? meta.repeat : null);
    // note 卡的 card.checked 永远是 false；完成状态要看卡内任务，
    // 否则已完成的笔记卡在「已完成」里仍会把日期胶囊标成逾期红色。
    const cardDone = cardIsComplete(card);
    if (cardDue || cardReminder || cardRepeat) {
      const chips = el.createDiv({ cls: "memoria-board-card-chips" });
      if (cardDue) {
        const offset = dueDayOffset(cardDue);
        const dueTime = card.dueTime ?? (card.type === "task" ? meta.dueTime : null);
        const chip = chips.createSpan({
          cls: "memoria-board-chip is-due",
          text: `📅 ${formatDueDay(cardDue)}${dueTime ? ` ${dueTime}` : ""}`,
        });
        if (!cardDone && offset !== null) {
          if (offset < 0) chip.addClass("is-overdue");
          else if (offset === 0) chip.addClass("is-today");
        }
      }
      if (cardReminder) {
        chips.createSpan({
          cls: "memoria-board-chip",
          text: `🔔 ${shortReminder(cardReminder)}`,
        });
      }
      if (cardRepeat) {
        chips.createSpan({
          cls: "memoria-board-chip",
          text: `🔁 ${shortRepeat(cardRepeat)}`,
        });
      }
    }
  }

  /** 紧凑模式下，只有正文确实被截断时才显示「展开全部」。 */
  private syncBoardCardExpand(
    btn: HTMLButtonElement,
    cardEl: HTMLElement,
    content: HTMLElement
  ): void {
    const update = () => {
      if (cardEl.hasClass("is-card-expanded")) {
        btn.removeClass("memoria-hidden");
        return;
      }
      const overflow = content.scrollHeight > content.clientHeight + 2;
      cardEl.toggleClass("is-compact-overflow", overflow);
      btn.toggleClass("memoria-hidden", !overflow);
    };
    requestAnimationFrame(() => requestAnimationFrame(update));
    window.setTimeout(update, 150);
  }

  /** 看板卡片正文里的任务复选框：勾选后写回 Markdown，并按清单完成度自动搬运。 */
  private bindCardChecklistToggle(
    content: HTMLElement,
    board: Board,
    column: string,
    card: BoardCard
  ): void {
    const inputs = Array.from(
      content.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox")
    );
    if (!inputs.length) return;

    // 「今天 / 本周 / 收藏」的卡片来自 memo：正文任务要写回 memo，
    // 不能走boards.saveCardByRef（系统看板没有对应 board 文件）。
    const memo = card.sourceMemo ?? card.sourceTask?.memo;
    if (memo) {
      // 收件箱 memo 卡的正文顺序与 parseTasks 的任务顺序一致；首行任务
      // 已经移入 body，直接按顺序绑定，兼容旧版双层任务标记。
      // 系统收件箱的任务卡则继续按正文任务文本匹配，避免首行任务错位。
      const tasks = card.sourceMemo
        ? parseTasks(memo)
        : parseTasks(memo).filter((task) => {
            const bodyTexts = new Set(
              card.body.map((line) =>
                line
                  .replace(/^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+/, "")
                  .trim()
              )
            );
            return bodyTexts.has(task.rawText.trim());
          });
      inputs.forEach((box, index) => {
        const task = tasks[index];
        if (!task) return;
        box.addEventListener("click", (evt) => evt.stopPropagation());
        box.addEventListener("change", () => {
          void this.memos
            .setTaskChecked(memo, task.rawText, box.checked)
            .then(() => this.render())
            .catch((e: unknown) => {
              box.checked = !box.checked;
              new Notice(String((e as Error)?.message ?? e));
            });
        });
      });
      return;
    }

    const taskLineIndexes: number[] = [];
    card.body.forEach((line, index) => {
      if (/^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\](?:\s+|$)/.test(line)) {
        taskLineIndexes.push(index);
      }
    });
    if (!taskLineIndexes.length) return;

    inputs.forEach((box, index) => {
      const bodyIndex = taskLineIndexes[index];
      if (bodyIndex === undefined) return;
      box.addEventListener("click", (evt) => evt.stopPropagation());
      box.addEventListener("change", () => {
        const line = card.body[bodyIndex];
        const rawTask = line.replace(
          /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s*/,
          ""
        );
        let op: Promise<void>;
        if (card.sourceMemo) {
          op = this.memos.setTaskChecked(card.sourceMemo, rawTask, box.checked);
        } else if (card.sourceTask) {
          op = this.memos.setTaskChecked(card.sourceTask.memo, rawTask, box.checked);
        } else {
          const body = [...card.body];
          body[bodyIndex] = line.replace(
            /^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\])/,
            `$1${box.checked ? "x" : " "}$3`
          );
          op = this.boards.saveCardByRef(
            board.path,
            column,
            card,
            { body, checked: card.type === "task" ? card.checked : false },
            { autoChecklist: true }
          );
        }
        void op
          .then(() => this.render())
          .catch((e: unknown) => {
            box.checked = !box.checked;
            new Notice(String((e as Error)?.message ?? e));
          });
      });
    });
  }

  private openCardModal(
    column: string,
    card: BoardCard | null,
    type: "task" | "note"
  ): void {
    const board = this.getBoard();
    if (!board) return;
    new CardEditorModal(this.app, boardCardAdapter(
      this.boards,
      board,
      column,
      card,
      type,
      (file) => this.saveImageFile(file)
    ), () => this.render()).open();
  }

  private openInboxTaskModal(task: ParsedTask | null): void {
    new CardEditorModal(this.app, inboxTaskAdapter(
      this.memos,
      task,
      (file) => this.saveImageFile(file)
    ), () => this.render()).open();
  }

  private openMemoNoteModal(column: string, memo: Memo): void {
    new CardEditorModal(this.app, memoNoteAdapter(
      this.memos,
      memo,
      column,
      (file) => this.saveImageFile(file)
    ), () => this.render()).open();
  }
}

/* ============================ 看板选择 / 新建 ============================ */

interface BoardPickerPopoverOptions {
  boards: BoardStore;
  currentPath: string;
  anchor: HTMLElement;
  openBoard: (path: string) => void;
  createBoard: () => void;
  onClose?: () => void;
}

/** 贴着「切换看板」按钮展开的紧凑看板列表，不再用居中弹窗。 */
function openBoardPickerPopover(
  opts: BoardPickerPopoverOptions
): ReturnType<typeof openPopover> {
  return openPopover({
    anchor: opts.anchor,
    cls: "memoria-board-switch-popover",
    width: 304,
    align: "right",
    gap: 8,
    onClose: opts.onClose,
    build: (el, api) => {
      const list = el.createDiv({ cls: "memoria-board-switch-list" });
      const boards = opts.boards.getCached();
      if (!boards.length) {
        list.createDiv({
          cls: "memoria-board-switch-empty",
          text: "还没有看板。",
        });
      }
      for (const board of boards) {
        const active = board.path === opts.currentPath;
        const row = list.createEl("button", {
          cls: "memoria-board-switch-item",
          attr: {
            type: "button",
            "aria-current": active ? "true" : "false",
            title: board.name,
          },
        });
        if (active) row.addClass("is-active");
        setIcon(
          row.createSpan({ cls: "memoria-board-switch-icon" }),
          board.system ? "inbox" : "square-kanban"
        );
        const text = row.createDiv({ cls: "memoria-board-switch-text" });
        const nameRow = text.createDiv({
          cls: "memoria-board-switch-name-row",
        });
        nameRow.createSpan({
          cls: "memoria-board-switch-name",
          text: board.name,
        });
        if (board.system) {
          nameRow.createSpan({
            cls: "memoria-board-switch-tag",
            text: "默认",
          });
        }
        text.createDiv({
          cls: "memoria-board-switch-meta",
          text: board.system
            ? "汇总待办、今天、本周与收藏"
            : `${board.columns.length} 列 · ${board.columns.reduce(
                (n, column) => n + column.cards.length,
                0
              )} 张卡片`,
        });
        if (active) {
          setIcon(
            row.createSpan({ cls: "memoria-board-switch-check" }),
            "check"
          );
        }
        row.addEventListener("click", (evt) => {
          evt.stopPropagation();
          api.close();
          if (!active) opts.openBoard(board.path);
        });
      }

      const foot = el.createDiv({ cls: "memoria-board-switch-foot" });
      const create = foot.createEl("button", {
        cls: "memoria-board-switch-create",
        attr: { type: "button" },
      });
      setIcon(
        create.createSpan({ cls: "memoria-board-switch-create-icon" }),
        "plus"
      );
      create.createSpan({ text: "新建看板" });
      create.addEventListener("click", (evt) => {
        evt.stopPropagation();
        api.close();
        opts.createBoard();
      });
    },
  });
}

export class BoardPickerModal extends Modal {
  private boards: BoardStore;
  private openBoard: (path: string) => void;

  constructor(app: App, boards: BoardStore, openBoard: (path: string) => void) {
    super(app);
    this.boards = boards;
    this.openBoard = openBoard;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("memoria-board-picker");
    this.modalEl.addClass("memoria-board-picker-shell");
    contentEl.createEl("h3", { text: "Memoria 看板" });
    const list = contentEl.createDiv({ cls: "memoria-board-picker-list" });
    const boards = this.boards.getCached();
    if (!boards.length) {
      list.createDiv({
        cls: "memoria-board-picker-empty",
        text: "还没有看板。新建一块，列名可以随时改。",
      });
    }
    for (const board of boards) {
      const item = list.createDiv({ cls: "memoria-board-picker-item" });
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      if (board.system) item.addClass("is-system");
      const icon = item.createSpan({ cls: "memoria-board-picker-icon" });
      setIcon(icon, board.system ? "inbox" : "square-kanban");
      const text = item.createDiv({ cls: "memoria-board-picker-text" });
      const nameRow = text.createDiv({ cls: "memoria-board-picker-name-row" });
      nameRow.createDiv({ cls: "memoria-board-picker-name", text: board.name });
      if (board.system) {
        nameRow.createSpan({ cls: "memoria-board-system-tag", text: "默认" });
      }
      text.createDiv({
        cls: "memoria-board-picker-meta",
        text: board.system
          ? "汇总待办、今天、本周与收藏 · 不可删除"
          : `${board.columns.length} 列 · ${board.columns.reduce((n, c) => n + c.cards.length, 0)} 张卡片`,
      });
      const pick = () => {
        this.close();
        this.openBoard(board.path);
      };
      item.addEventListener("click", pick);
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pick();
        }
      });
    }
    const foot = contentEl.createDiv({ cls: "memoria-board-picker-foot" });
    const create = foot.createEl("button", { cls: "mod-cta", text: "新建看板" });
    create.addEventListener("click", () => {
      this.close();
      new NewBoardModal(this.app, this.boards, (path) => this.openBoard(path)).open();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class NewBoardModal extends Modal {
  private boards: BoardStore;
  private created: (path: string) => void;

  constructor(app: App, boards: BoardStore, created: (path: string) => void) {
    super(app);
    this.boards = boards;
    this.created = created;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("memoria-board-new");
    this.modalEl.addClass("memoria-board-new-shell");
    contentEl.createEl("h3", { text: "新建看板" });
    let name = "";
    let columns = "待办\n进行中\n已完成";
    new Setting(contentEl)
      .setName("看板名称")
      .addText((text) =>
        text.setPlaceholder("例如：项目看板").onChange((value) => {
          name = value;
        })
      );
    new Setting(contentEl)
      .setName("列")
      .setDesc("一行一个，创建后仍可改名、排序、增删")
      .addTextArea((area) => {
        area.setValue(columns);
        area.inputEl.rows = 4;
        area.onChange((value) => {
          columns = value;
        });
      });
    const foot = contentEl.createDiv({ cls: "memoria-board-modal-foot" });
    const cancel = foot.createEl("button", { text: "取消" });
    cancel.addEventListener("click", () => this.close());
    const create = foot.createEl("button", { cls: "mod-cta", text: "创建看板" });
    create.addEventListener("click", () => {
      const seen = new Set<string>();
      const cols = columns
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => {
          if (!s || seen.has(s)) return false;
          seen.add(s);
          return true;
        });
      if (!name.trim()) {
        new Notice("先给看板起个名字");
        return;
      }
      void this.boards
        .createBoard(name.trim(), cols)
        .then((board) => {
          this.close();
          this.created(board.path);
        })
        .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/* ============================ 卡片编辑（看板卡 / 收件箱任务共用） ============================ */

interface EditorState {
  type: "task" | "note";
  /** 标题（不含任何标记） */
  title: string;
  body: string[];
  due: string | null;
  time: string | null;
  reminder: string | null;
  repeat: string | null;
  priority: BoardPriority;
  checked: boolean;
}

interface EditorAdapter {
  /** 底部显示的所属列（可切换时会随选择更新） */
  columnLabel: string;
  /** 可切换到的列；不提供则底部只读 */
  columns?: string[];
  /** 切换所属列（先移动卡片，保存时再写内容） */
  moveColumn?: (column: string) => Promise<void>;
  allowTypeToggle: boolean;
  /** 是否允许把日期保存为卡片级时间（自定义看板卡 / 收件箱任务） */
  allowCardDue: boolean;
  deletable: boolean;
  /** 编辑器「更多 → 删除」确认框里的说明；默认只删当前卡 */
  deleteDescription?: string;
  /** 打开时把编辑区滚动到顶部（光标仍放在末尾，方便继续输入） */
  startAtTop?: boolean;
  initial: EditorState;
  /** 图片引用的解析基准（看板文件 / memo 文件） */
  imageSourcePath: string;
  /** 保存粘贴/选择进来的图片，返回 vault 内的路径 */
  saveImage: (file: File) => Promise<string>;
  persist: (state: EditorState) => Promise<void>;
  remove: () => Promise<void>;
}

function buildCardRaw(state: EditorState, includeDueToken = false): string {
  const title = state.title.trim();
  if (state.type !== "task") {
    return withBoardPriority(title, state.priority);
  }
  const token =
    includeDueToken && state.due
      ? formatDueToken(state.due, state.time, null, state.reminder, state.repeat)
      : "";
  return withBoardPriority(token ? `${title} ${token}` : title, state.priority);
}

function cleanBody(body: string[]): string[] {
  const lines = body.map((l) => l.replace(/\s+$/, ""));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

/** 把快捷输入里的日期/优先级写到正文最后一个任务行；纯笔记没有任务时由 noteHead 回退到首行。 */
function applyComposerMetaToBody(
  body: string[],
  token: string,
  priority: BoardPriority
): string[] {
  if (!token && priority === "none") return body;
  let target = -1;
  for (let i = 0; i < body.length; i++) {
    if (/^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+/.test(body[i])) target = i;
  }
  if (target < 0) return body;
  const match = body[target].match(
    /^(\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+)(.*)$/
  );
  if (!match) return body;
  const base = token ? stripDueMarkers(match[2]).trim() : match[2].trim();
  const text =
    priority === "none"
      ? base
      : withBoardPriority(base, priority);
  const next = [...body];
  next[target] = `${match[1]}${[text, token].filter(Boolean).join(" ")}`;
  return next;
}

/** 去掉正文共同的基准缩进，避免看板窄卡片里列表被整体推右。 */
function dedentBodyLines(body: string[]): string[] {
  const nonEmpty = body.filter((line) => line.trim());
  if (!nonEmpty.length) return body;
  const minIndent = Math.min(
    ...nonEmpty.map((line) => line.match(/^[ \t]*/)?.[0].length ?? 0)
  );
  if (minIndent <= 0) return body;
  return body.map((line) =>
    line.trim() ? line.slice(Math.min(minIndent, line.length)) : line
  );
}

function boardCardAdapter(
  boards: BoardStore,
  board: Board,
  column: string,
  card: BoardCard | null,
  type: "task" | "note",
  saveImage: (file: File) => Promise<string>
): EditorAdapter {
  let currentColumn = column;
  const canMove =
    Boolean(card) &&
    !isArchiveColumn(column) &&
    board.columns.some((c) => c.name === column);
  const parsed = card ? parseBoardPriority(card.raw) : { raw: "", priority: "none" as BoardPriority };
  const meta = card ? parseTaskRaw(parsed.raw) : null;
  const initial: EditorState = {
    type: card?.type ?? type,
    title: card
      ? card.type === "task"
        ? stripDueMarkers(parsed.raw).trim()
        : parsed.raw
      : "",
    body: card?.body ?? [],
    due: card?.due ?? meta?.due ?? null,
    time: card?.dueTime ?? meta?.dueTime ?? null,
    reminder: card?.reminder ?? meta?.reminder ?? null,
    repeat: card?.repeat ?? meta?.repeat ?? null,
    priority: parsed.priority,
    checked: card?.checked ?? false,
  };
  return {
    columnLabel: column || "收件箱",
    columns: canMove
      ? board.columns
          .map((c) => c.name)
          .filter((name) => !isArchiveColumn(name))
      : undefined,
    moveColumn: canMove
      ? async (target) => {
          await boards.moveCardByRef(board.path, currentColumn, card!, target);
          currentColumn = target;
        }
      : undefined,
    allowTypeToggle: true,
    allowCardDue: true,
    deletable: Boolean(card),
    initial,
    imageSourcePath: board.path,
    saveImage,
    persist: async (state) => {
      // 自定义看板：时间只写卡片元数据，不写进正文。
      const raw = buildCardRaw(state, false);
      const body = cleanBody(state.body);
      // 纯任务卡没有独立标题，正文里的第一行就是任务列表；
      // 只有标题和正文都为空时才真正拒绝保存。
      if (!raw && body.length === 0) throw new Error("内容不能为空");
      if (!raw && state.type === "task") throw new Error("标题不能为空");
      const dueMeta = {
        due: state.due,
        dueTime: state.time,
        reminder: state.reminder ?? (state.time ? "准时" : null),
        repeat: state.repeat,
      };
      if (card) {
        await boards.saveCardByRef(
          board.path,
          currentColumn,
          card,
          {
            type: state.type,
            raw,
            body,
            checked: state.type === "task" ? state.checked : false,
            ...dueMeta,
          },
          {
            applyChecked: state.type === "task" && state.checked !== card.checked,
            autoChecklist: true,
          }
        );
      } else {
        await boards.addCard(board.path, currentColumn, state.type, raw, body, dueMeta);
        if (state.type === "task" && state.checked) {
          await boards.setCardChecked(board.path, raw, true);
        }
      }
    },
    remove: async () => {
      if (!card) return;
      await boards.deleteCardByRef(board.path, currentColumn, card);
    },
  };
}

/** 从主页看板来源卡片直接打开卡片编辑器（支持归档区卡片）。 */
export function openBoardCardEditor(
  app: App,
  boards: BoardStore,
  memos: MemoStore,
  board: Board,
  column: string,
  card: BoardCard,
  onSaved: () => void
): void {
  const saveImage = async (file: File): Promise<string> => {
    const ext = (file.name.split(".").pop() || "png").toLowerCase();
    return memos.saveImageAttachment(await file.arrayBuffer(), ext);
  };
  new CardEditorModal(
    app,
    boardCardAdapter(boards, board, column, card, card.type, saveImage),
    onSaved
  ).open();
}

function inboxTaskAdapter(
  memos: MemoStore,
  task: ParsedTask | null,
  saveImage: (file: File) => Promise<string>
): EditorAdapter {
  const parsed = task
    ? parseBoardPriority(task.rawText)
    : { raw: "", priority: "none" as BoardPriority };
  const meta = task ? parseTaskRaw(parsed.raw) : null;
  const initial: EditorState = {
    type: "task",
    title: task ? stripDueMarkers(parsed.raw).trim() : "",
    body: task?.body ?? [],
    due: meta?.due ?? null,
    time: meta?.dueTime ?? null,
    reminder: meta?.reminder ?? null,
    repeat: meta?.repeat ?? null,
    priority: parsed.priority,
    checked: task?.checked ?? false,
  };
  return {
    columnLabel: "收件箱",
    allowTypeToggle: false,
    allowCardDue: true,
    deletable: Boolean(task),
    deleteDescription: "只删这条任务，不影响 memo 里的其它内容。",
    initial,
    imageSourcePath: task?.memo.file ?? "",
    saveImage,
    persist: async (state) => {
      const raw = buildCardRaw(state, true);
      if (!raw) throw new Error("任务不能为空");
      const body = cleanBody(state.body);
      if (task) {
        await memos.updateTask(task.memo, task.rawText, raw, body, state.checked);
      } else {
        const head = `- [${state.checked ? "x" : " "}] ${raw}`;
        const content = body.length
          ? [head, ...body.map((line) => `  ${line}`)].join("\n")
          : head;
        await memos.addMemo(content);
      }
    },
    remove: async () => {
      if (!task) return;
      await memos.deleteTask(task.memo, task.rawText);
    },
  };
}

/** 系统看板「今天 / 本周 / 收藏」里的普通笔记卡：直接编辑来源 memo。 */
function memoNoteAdapter(
  memos: MemoStore,
  memo: Memo,
  columnLabel: string,
  saveImage: (file: File) => Promise<string>
): EditorAdapter {
  const rawLines = memo.content.replace(/\r\n/g, "\n").split("\n");
  const firstLine = rawLines[0] ?? "";
  const firstMeta = parseTaskRaw(firstLine);
  const firstIsTask = /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s+/.test(firstLine);
  const firstTitle = stripDueMarkers(firstLine).trim();
  const initial: EditorState = {
    type: "note",
    // 普通笔记的首行可能是标题；任务型 memo 的首行仍是任务行。
    // 日期 token 从编辑区剥离，改由顶部日期按钮统一管理，保存时再写回首行。
    title: firstIsTask ? normalizeMemoTaskLine(firstTitle) : firstTitle,
    body: rawLines.slice(1),
    due: firstMeta?.due ?? null,
    time: firstMeta?.dueTime ?? null,
    reminder: firstMeta?.reminder ?? null,
    repeat: firstMeta?.repeat ?? null,
    priority: "none",
    checked: false,
  };
  return {
    columnLabel: columnLabel || "收件箱",
    allowTypeToggle: false,
    allowCardDue: true,
    deletable: true,
    deleteDescription: "会删除这条 Memoria memo，包括里面的所有任务和正文。",
    startAtTop: true,
    initial,
    imageSourcePath: memo.file,
    saveImage,
    persist: async (state) => {
      const token =
        state.due
          ? formatDueToken(state.due, state.time, null, state.reminder, state.repeat)
          : "";
      const title = stripDueMarkers(state.title).trim();
      const lines = cleanBody([`${title}${token ? ` ${token}` : ""}`.trim(), ...state.body]);
      if (!lines.join("").trim()) throw new Error("笔记不能为空");
      await memos.editMemo(memo, lines.join("\n"));
    },
    remove: async () => {
      await memos.deleteMemo(memo);
    },
  };
}

class CardEditorModal extends Modal {
  private adapter: EditorAdapter;
  private onSaved: () => void;
  private state: EditorState;
  private dirty = false;
  private skipSave = false;
  private saving = false;
  private wrapHandler = new WrapHandler();
  private liveEditor: LiveMarkdownInput | null = null;

  constructor(app: App, adapter: EditorAdapter, onSaved: () => void) {
    super(app);
    this.adapter = adapter;
    this.onSaved = onSaved;
    this.state = {
      ...adapter.initial,
      body: [...adapter.initial.body],
    };
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("memoria-card-editor");
    this.modalEl.addClass("memoria-card-editor-shell");

    /* ---------------- 顶部：复选框 + 日期 + 提醒 / 重复标记 + 优先级 + 关闭 ---------------- */
    const top = contentEl.createDiv({ cls: "memoria-card-editor-top" });
    const check = top.createEl("input", {
      type: "checkbox",
      cls: "memoria-card-editor-check",
      attr: { "aria-label": "完成状态" },
    });
    check.checked = this.state.checked;
    check.addEventListener("change", () => {
      this.state.checked = check.checked;
      this.dirty = true;
    });

    const dateBtn = top.createEl("button", {
      cls: "memoria-card-editor-date",
      attr: { type: "button", "aria-label": "设置日期", title: "设置日期" },
    });
    const paintDate = () => {
      dateBtn.empty();
      setIcon(dateBtn.createSpan({ cls: "memoria-card-editor-icon" }), "calendar");
      const day = formatDueDay(this.state.due);
      const label = this.state.due
        ? this.state.time
          ? `${day} ${this.state.time}`
          : day
        : "日期";
      dateBtn.createSpan({ text: label });
      dateBtn.toggleClass("is-empty", !this.state.due);
    };
    paintDate();

    const extra = top.createDiv({ cls: "memoria-card-editor-extra" });
    const paintExtra = () => {
      extra.empty();
      if (this.state.reminder) {
        const chip = extra.createEl("button", {
          cls: "memoria-card-editor-tag",
          attr: { type: "button", title: "提醒" },
        });
        setIcon(chip.createSpan({ cls: "memoria-card-editor-icon" }), "bell");
        chip.createSpan({ text: shortReminder(this.state.reminder) });
        chip.addEventListener("click", (evt) => {
          evt.stopPropagation();
          openPicker();
        });
      }
      if (this.state.repeat) {
        const chip = extra.createEl("button", {
          cls: "memoria-card-editor-tag",
          attr: { type: "button", title: "重复" },
        });
        setIcon(chip.createSpan({ cls: "memoria-card-editor-icon" }), "repeat");
        chip.createSpan({ text: shortRepeat(this.state.repeat) });
        chip.addEventListener("click", (evt) => {
          evt.stopPropagation();
          openPicker();
        });
      }
    };
    paintExtra();

    const openPicker = () => {
      openDuePicker({
        anchor: dateBtn,
        initial: {
          date: this.state.due,
          time: this.state.time,
          reminder: this.state.reminder,
          repeat: this.state.repeat,
        },
        dueDays: new Set(),
        onApply: (value) => {
          this.state.due = value?.date ?? null;
          this.state.time = value?.time ?? null;
          this.state.reminder = value?.reminder ?? null;
          this.state.repeat = value?.repeat ?? null;
          this.dirty = true;
          paintDate();
          paintExtra();
        },
      });
    };
    dateBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      openPicker();
    });

    const flagBtn = top.createEl("button", {
      cls: "memoria-card-editor-flag",
      attr: { type: "button", "aria-label": "优先级", title: "优先级" },
    });
    const paintFlag = () => {
      flagBtn.className = `memoria-card-editor-flag is-${this.state.priority}`;
      flagBtn.empty();
      setIcon(flagBtn.createSpan({ cls: "memoria-card-editor-icon" }), "flag");
    };
    paintFlag();
    flagBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      openPriorityPicker(flagBtn, this.state.priority, (value) => {
        this.state.priority = value;
        this.dirty = true;
        paintFlag();
      });
    });

    const syncTypeControls = () => {
      const isTask = this.state.type === "task";
      const showTop = this.adapter.allowCardDue || isTask;
      top.toggleClass("memoria-hidden", !showTop);
      check.toggleClass("memoria-hidden", !isTask);
      // 自定义看板不再区分任务卡/笔记卡：笔记卡也要能设置卡片级日期。
      dateBtn.toggleClass("memoria-hidden", !this.adapter.allowCardDue);
      extra.toggleClass("memoria-hidden", !this.adapter.allowCardDue);
      flagBtn.toggleClass("memoria-hidden", !isTask);
    };
    syncTypeControls();

    /* ---------------- 中间：一个 Markdown 实时预览编辑框 ----------------
     * 第一行作为卡片标题，其余行作为正文；图片引用直接渲染成图片。
     * 底层复用 Obsidian MarkdownEditor（与 Kanban 插件相同），不再使用 textarea。 */
    const sourceFile =
      (this.app.vault.getAbstractFileByPath(this.adapter.imageSourcePath) as TFile | null) ??
      this.app.workspace.getActiveFile() ??
      null;
    let resizeEditor: LiveMarkdownInput | null = null;
    const initialEditorLines = this.state.title
      ? [this.state.title, ...this.state.body]
      : [...this.state.body];
    const editor = new LiveMarkdownInput({
      app: this.app,
      parent: contentEl,
      file: sourceFile,
      value: initialEditorLines.join("\n"),
      placeholder: "输入内容，支持 Markdown",
      className:
        "memoria-card-editor-body memoria-card-editor-content memoria-card-editor-live",
      onResize: () =>
        resizeEditor?.autoSize(Math.round(window.innerHeight * 0.4)),
    });
    resizeEditor = editor;
    this.liveEditor = editor;
    const autosize = () => {
      editor.autoSize(Math.round(window.innerHeight * 0.4));
    };
    const syncFromEditor = () => {
      const lines = editor.value.split(/\r?\n/);
      // 没有独立标题的纯任务卡：第一行仍是正文任务列表，不能把它吃掉当标题。
      const first = lines[0] ?? "";
      const firstIsTask = /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\](?:\s+|$)/.test(
        first
      );
      if (!this.state.title && firstIsTask) {
        this.state.title = "";
        this.state.body = lines;
      } else {
        this.state.title = lines.shift() ?? "";
        this.state.body = lines;
      }
      this.dirty = true;
    };
    const insertSavedImage = (path: string) => {
      insertImageReference(editor, path);
      syncFromEditor();
      autosize();
      editor.focus();
    };
    const importImages = async (files: File[]) => {
      for (const file of files) {
        try {
          insertSavedImage(await this.adapter.saveImage(file));
        } catch (err) {
          console.error("[Memoria] Failed to add card image:", err);
          new Notice(String((err as Error)?.message ?? err));
        }
      }
    };
    editor.addEventListener("input", () => {
      syncFromEditor();
      autosize();
    });
    editor.addEventListener("paste", (e) => {
      const files = imageFilesFromData(e.clipboardData, true);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      void importImages(files);
    });
    editor.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    editor.addEventListener("drop", (e) => {
      const files = imageFilesFromData(e.dataTransfer, false);
      if (!files.length) return;
      e.preventDefault();
      void importImages(files);
    });
    editor.addEventListener("keydown", (e) => {
      // 选中文本 + ** / * / ~~ / ` 的 Markdown 包裹快捷键
      if (this.wrapHandler.handleKey(e, editor)) {
        e.preventDefault();
      }
    });

    // 点击弹窗内容里的空白处即可退出；编辑器和工具栏、底部操作区不会触发。
    contentEl.addEventListener("click", (e) => {
      if (e.target === contentEl) this.close();
    });

    /* ---------------- 与主页输入框一致的编辑工具 ---------------- */
    const insertText = (text: string) => {
      const start = editor.selectionStart ?? editor.value.length;
      const end = editor.selectionEnd ?? editor.value.length;
      const selected = editor.value.slice(start, end);
      // 同主页输入框：先聚焦，标签候选框才不会锚到工具栏按钮上。
      editor.focus();
      editor.setSelectionRange(start, end);
      editor.replaceRange(start, end, start === end ? text : text + selected);
      syncFromEditor();
      autosize();
    };

    const insertList = (prefix: string, ordered: boolean) => {
      const start = editor.selectionStart ?? editor.value.length;
      const end = editor.selectionEnd ?? editor.value.length;
      if (start !== end) {
        const selected = editor.value.slice(start, end);
        const lines = selected.split("\n");
        const wrapped = lines
          .map((line, index) => (ordered ? `${index + 1}. ${line}` : `${prefix}${line}`))
          .join("\n");
        const before = editor.value.slice(0, start);
        const atLineStart = start === 0 || before.endsWith("\n");
        editor.replaceRange(start, end, `${atLineStart ? "" : "\n"}${wrapped}`);
        syncFromEditor();
        autosize();
        editor.focus();
        return;
      }
      const before = editor.value.slice(0, start);
      const atLineStart = start === 0 || before.endsWith("\n");
      let nextPrefix = prefix;
      if (ordered) {
        const lines = before.replace(/\n$/, "").split("\n");
        let nextNumber = 1;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].trim()) break;
          const match = lines[i].match(/^(\d+)\.\s/);
          if (match) nextNumber = parseInt(match[1], 10) + 1;
          break;
        }
        nextPrefix = `${nextNumber}. `;
      }
      insertText(atLineStart ? nextPrefix : `\n${nextPrefix}`);
    };

    const currentLine = () => {
      const value = editor.value;
      const caret = editor.selectionStart ?? value.length;
      const lineStart = value.lastIndexOf("\n", Math.max(0, caret - 1)) + 1;
      const lineEndIndex = value.indexOf("\n", caret);
      const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex;
      return { value, lineStart, lineEnd, line: value.slice(lineStart, lineEnd) };
    };

    const replaceCurrentLine = (nextLine: string) => {
      const info = currentLine();
      editor.replaceRange(info.lineStart, info.lineEnd, nextLine);
      syncFromEditor();
      autosize();
      editor.focus();
    };

    const currentLinePriority = (): BoardPriority => {
      const line = currentLine().line;
      if (line.includes("🔺") || line.includes("⏫")) return "high";
      if (line.includes("🔼")) return "medium";
      if (line.includes("🔽") || line.includes("⏬")) return "low";
      return "none";
    };

    const priorityMark: Record<Exclude<BoardPriority, "none">, string> = {
      high: "⏫",
      medium: "🔼",
      low: "🔽",
    };

    const applyPriorityToLine = (priority: BoardPriority) => {
      const info = currentLine();
      const marks = ["🔺", "⏫", "🔼", "🔽", "⏬"];
      const taskMatch = info.line.match(/^(\s*[-*+]\s+\[(?: |x|X)\]\s+)(.*)$/);
      let prefix = "";
      let body = info.line;
      if (taskMatch) {
        prefix = taskMatch[1];
        body = taskMatch[2];
      } else {
        if (priority === "none") return;
        const indent = info.line.match(/^\s*/)?.[0] ?? "";
        prefix = `${indent}- [ ] `;
        body = info.line.slice(indent.length);
      }
      for (const mark of marks) body = body.split(mark).join(" ");
      body = body.replace(/[ \t]{2,}/g, " ").trim();
      if (priority !== "none") {
        const mark = priorityMark[priority];
        body = body ? `${body} ${mark}` : mark;
      }
      replaceCurrentLine(`${prefix}${body}`);
    };

    const applyPriority = (priority: BoardPriority) => {
      if (this.state.type === "task") {
        this.state.priority = priority;
        this.dirty = true;
        paintFlag();
        return;
      }
      applyPriorityToLine(priority);
    };

    const openPriorityMenu = (evt: MouseEvent) => {
      const current = this.state.type === "task" ? this.state.priority : currentLinePriority();
      const menu = new Menu();
      const options: Array<{ value: Exclude<BoardPriority, "none">; label: string }> = [
        { value: "high", label: "高优先级" },
        { value: "medium", label: "中优先级" },
        { value: "low", label: "低优先级" },
      ];
      for (const option of options) {
        menu.addItem((item) => {
          item
            .setTitle(option.label)
            .setIcon("flag")
            .setChecked(current === option.value)
            .onClick(() => applyPriority(option.value));
        });
      }
      menu.addSeparator();
      menu.addItem((item) => {
        item
          .setTitle("无优先级")
          .setIcon("circle-slash")
          .setChecked(current === "none")
          .onClick(() => applyPriority("none"));
      });
      menu.showAtMouseEvent(evt);
    };

    const applyDueTokenToLine = (token: string | null) => {
      const info = currentLine();
      let line = info.line
        .replace(/(?:📅|📆)\s*\d{4}-\d{2}-\d{2}/g, "")
        .replace(/(?:⏰|🕘)\s*\d{1,2}:\d{2}(?:\s*[-–~]\s*\d{1,2}:\d{2})?/g, "")
        .replace(/(?:🔔|🔕)\s*(?:准时|提前\d+(?:分钟|小时|天))/g, "")
        .replace(/(?:🔁|🔂)\s*(?:每周工作日|每天|每周|每月|每年)/g, "")
        .replace(/\s{2,}/g, " ")
        .replace(/\s+$/g, "");
      if (token) line = `${line} ${token}`.replace(/^\s+/, "");
      replaceCurrentLine(line);
    };

    const openDueMenu = (anchor: HTMLElement) => {
      if (this.adapter.allowCardDue) {
        openDuePicker({
          anchor,
          initial: {
            date: this.state.due,
            time: this.state.time,
            reminder: this.state.reminder,
            repeat: this.state.repeat,
          },
          dueDays: new Set(),
          onApply: (value) => {
            this.state.due = value?.date ?? null;
            this.state.time = value?.time ?? null;
            this.state.reminder = value?.reminder ?? null;
            this.state.repeat = value?.repeat ?? null;
            this.dirty = true;
            paintDate();
            paintExtra();
          },
        });
        return;
      }
      const info = currentLine();
      const dateMatch = info.line.match(/(?:📅|📆)\s*(\d{4}-\d{2}-\d{2})/);
      const timeMatch = info.line.match(/(?:⏰|🕘)\s*(\d{1,2}:\d{2})(?:\s*[-–~]\s*(\d{1,2}:\d{2}))?/);
      const reminderMatch = info.line.match(/(?:🔔|🔕)\s*(准时|提前\d+(?:分钟|小时|天))/);
      const repeatMatch = info.line.match(/(?:🔁|🔂)\s*(每周工作日|每天|每周|每月|每年)/);
      openDuePicker({
        anchor,
        initial: {
          date: dateMatch ? dateMatch[1] : null,
          time: timeMatch ? timeMatch[1].padStart(5, "0") : null,
          reminder: reminderMatch ? reminderMatch[1] : null,
          repeat: repeatMatch ? repeatMatch[1] : null,
        },
        dueDays: new Set(),
        onApply: (value) => {
          applyDueTokenToLine(
            value?.date
              ? formatDueToken(value.date, value.time, null, value.reminder, value.repeat)
              : null
          );
        },
      });
    };

    const insertTable = (rows: number, cols: number) => {
      const header = "| " + Array(cols).fill("  ").join(" | ") + " |";
      const separator = "| " + Array(cols).fill("--").join(" | ") + " |";
      const body = Array(Math.max(0, rows - 1))
        .fill(null)
        .map(() => "| " + Array(cols).fill("  ").join(" | ") + " |");
      let prefix = "";
      let suffix = "\n";
      const value = editor.value;
      const start = editor.selectionStart ?? value.length;
      const before = value.slice(0, start);
      if (before.length > 0 && !before.endsWith("\n\n")) {
        prefix = before.endsWith("\n") ? "\n" : "\n\n";
      }
      const after = value.slice(start);
      if (after && !after.startsWith("\n")) suffix = "\n\n";
      insertText(`${prefix}${[header, separator, ...body].join("\n")}${suffix}`);
    };

    const openTableMenu = (evt: MouseEvent) => {
      const menu = new Menu();
      for (const [rows, cols] of [
        [2, 2],
        [2, 3],
        [3, 3],
        [3, 4],
        [4, 4],
      ] as Array<[number, number]>) {
        menu.addItem((item) =>
          item.setTitle(`${rows} × ${cols} 表格`).setIcon("table").onClick(() => insertTable(rows, cols))
        );
      }
      menu.showAtMouseEvent(evt);
    };

    const tools = contentEl.createDiv({ cls: "memoria-card-editor-tools" });
    const toolsLeft = tools.createDiv({ cls: "memoria-card-editor-tools-left" });
    const addTool = (
      icon: string,
      label: string,
      onClick: (evt: MouseEvent, anchor: HTMLElement) => void
    ) => {
      const button = toolsLeft.createEl("button", {
        cls: "memoria-card-editor-icon-btn",
        attr: { type: "button", "aria-label": label, title: label },
      });
      setIcon(button, icon);
      button.addEventListener("click", (evt) => {
        evt.stopPropagation();
        onClick(evt, button);
      });
      return button;
    };

    addTool("hash", "插入标签", () => insertText("#"));
    addTool("image", "插入图片", () => {
      pickImageFiles((files) => void importImages(files));
    });
    addTool("list", "无序列表", () => insertList("- ", false));
    addTool("list-ordered", "有序列表", () => insertList("", true));
    addTool("square-check", "任务列表", () => insertList("- [ ] ", false));
    addTool("flag", "设置优先级", (evt) => openPriorityMenu(evt));
    addTool("table", "插入表格", (evt) => openTableMenu(evt));
    addTool("calendar-clock", "设置到期时间", (_evt, anchor) => openDueMenu(anchor));

    /* ---------------- 底部：所属列（可切换） + 更多 ---------------- */
    const foot = contentEl.createDiv({ cls: "memoria-card-editor-foot" });
    const list = foot.createDiv({ cls: "memoria-card-editor-list" });
    const paintList = () => {
      list.empty();
      setIcon(list.createSpan({ cls: "memoria-card-editor-list-icon" }), "inbox");
      list.createSpan({ text: this.adapter.columnLabel });
      const switchable = Boolean(
        this.adapter.columns &&
          this.adapter.columns.length > 1 &&
          this.adapter.moveColumn
      );
      list.toggleClass("is-switchable", switchable);
      if (switchable) {
        list.setAttribute("role", "button");
        list.setAttribute("tabindex", "0");
        list.setAttribute("aria-label", "切换所属列");
        setIcon(
          list.createSpan({ cls: "memoria-card-editor-list-caret" }),
          "chevron-down"
        );
      } else {
        list.removeAttribute("role");
        list.removeAttribute("tabindex");
        list.removeAttribute("aria-label");
      }
    };
    paintList();

    const openColumnMenu = (x: number, y: number) => {
      const columns = (this.adapter.columns ?? []).filter(
        (column) => column !== this.adapter.columnLabel
      );
      if (!columns.length || !this.adapter.moveColumn) return;
      const menu = new Menu();
      for (const column of columns) {
        menu.addItem((item) =>
          item
            .setTitle(column)
            .setIcon("arrow-right")
            .onClick(() => {
              void this.adapter
                .moveColumn!(column)
                .then(() => {
                  this.adapter.columnLabel = column;
                  paintList();
                  this.onSaved();
                })
                .catch((e: unknown) =>
                  new Notice(String((e as Error)?.message ?? e))
                );
            })
        );
      }
      menu.showAtPosition({ x, y });
    };

    list.addEventListener("click", (evt) => {
      evt.stopPropagation();
      if (!this.adapter.moveColumn) return;
      const rect = list.getBoundingClientRect();
      openColumnMenu(rect.left, rect.bottom + 4);
    });
    list.addEventListener("keydown", (evt) => {
      if (evt.key !== "Enter" && evt.key !== " ") return;
      evt.preventDefault();
      evt.stopPropagation();
      if (!this.adapter.moveColumn) return;
      const rect = list.getBoundingClientRect();
      openColumnMenu(rect.left, rect.bottom + 4);
    });

    const actions = foot.createDiv({ cls: "memoria-card-editor-actions" });
    const more = actions.createEl("button", {
      cls: "memoria-card-editor-icon-btn",
      attr: { type: "button", "aria-label": "更多", title: "更多" },
    });
    setIcon(more, "more-horizontal");
    more.addEventListener("click", (evt) => {
      evt.stopPropagation();
      const menu = new Menu();
      if (this.adapter.allowTypeToggle) {
        menu.addItem((item) =>
          item
            .setTitle(this.state.type === "task" ? "转为笔记" : "转为任务")
            .setIcon(this.state.type === "task" ? "file-text" : "check-square")
            .onClick(() => {
              this.state.type = this.state.type === "task" ? "note" : "task";
              this.dirty = true;
              syncTypeControls();
            })
        );
      }
      if (this.adapter.deletable) {
        if (this.adapter.allowTypeToggle) menu.addSeparator();
        menu.addItem((item) =>
          item
            .setTitle("删除")
            .setIcon("trash")
            .onClick(() => {
              new ConfirmModal(
                this.app,
                this.state.type === "task" ? "删除这条任务？" : "删除这张卡片？",
                this.adapter.deleteDescription ??
                  "只删这一条，不影响其它内容。",
                () => {
                  this.skipSave = true;
                  void this.adapter
                    .remove()
                    .then(() => {
                      this.onSaved();
                      this.close();
                    })
                    .catch((e: unknown) =>
                      new Notice(String((e as Error)?.message ?? e))
                    );
                }
              ).open();
            })
        );
      }
      menu.showAtMouseEvent(evt);
    });

    window.setTimeout(() => {
      editor.focus();
      const len = editor.value.length;
      editor.setSelectionRange(len, len);
      autosize();
      if (this.adapter.startAtTop) {
        window.setTimeout(() => {
          editor.scrollTop = 0;
        }, 0);
      }
    }, 0);
  }

  onClose(): void {
    // 用户可能从空白行开始粘贴，保存前把第一条非空行提为标题，避免明明有内容却判空。
    // 但纯任务卡没有标题：第一行就是 Markdown 任务列表，必须留在正文里。
    const lines = [this.state.title, ...this.state.body];
    const firstContent = lines.findIndex((line) => line.trim().length > 0);
    if (firstContent > 0) {
      const firstLine = lines[firstContent];
      const firstIsTask = /^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\](?:\s+|$)/.test(
        firstLine
      );
      if (!this.state.title.trim() && firstIsTask) {
        this.state.title = "";
        this.state.body = lines.slice(firstContent);
      } else {
        this.state.title = firstLine;
        this.state.body = lines.slice(firstContent + 1);
      }
    }
    const empty =
      this.state.title.trim().length === 0 &&
      !this.state.body.some((line) => line.trim().length > 0);
    const shouldSave = this.dirty && !this.skipSave && !this.saving && !empty;
    closeAllPopovers();
    this.liveEditor?.destroy();
    this.liveEditor = null;
    this.contentEl.empty();
    if (this.dirty && empty && !this.skipSave) {
      new Notice("内容不能为空，本次修改未保存");
    }
    if (!shouldSave) return;
    this.saving = true;
    void this.adapter
      .persist(this.state)
      .then(() => this.onSaved())
      .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)))
      .finally(() => {
        this.saving = false;
      });
  }
}

/* ============================ 小工具弹窗 ============================ */

class PromptModal extends Modal {
  private titleText: string;
  private value: string;
  private submit: (value: string) => void;

  constructor(app: App, title: string, value: string, submit: (value: string) => void) {
    super(app);
    this.titleText = title;
    this.value = value;
    this.submit = submit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: this.titleText });
    const input = contentEl.createEl("input", { type: "text", cls: "memoria-prompt-input" });
    input.value = this.value;
    const foot = contentEl.createDiv({ cls: "memoria-board-modal-foot" });
    const cancel = foot.createEl("button", { text: "取消" });
    cancel.addEventListener("click", () => this.close());
    const ok = foot.createEl("button", { cls: "mod-cta", text: "确定" });
    const commit = () => {
      this.submit(input.value);
      this.close();
    };
    ok.addEventListener("click", commit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") commit();
    });
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class ConfirmModal extends Modal {
  private titleText: string;
  private desc: string;
  private confirm: () => void;
  private confirmText: string;
  private warning: boolean;

  constructor(
    app: App,
    title: string,
    desc: string,
    confirm: () => void,
    confirmText = "删除",
    warning = true
  ) {
    super(app);
    this.titleText = title;
    this.desc = desc;
    this.confirm = confirm;
    this.confirmText = confirmText;
    this.warning = warning;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: this.titleText });
    contentEl.createEl("p", { text: this.desc, cls: "memoria-confirm-desc" });
    const foot = contentEl.createDiv({ cls: "memoria-board-modal-foot" });
    const cancel = foot.createEl("button", { text: "取消" });
    cancel.addEventListener("click", () => this.close());
    const ok = foot.createEl("button", {
      cls: this.warning ? "mod-warning" : undefined,
      text: this.confirmText,
    });
    ok.addEventListener("click", () => {
      this.close();
      this.confirm();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** 供外部（Memoria 顶栏 / 命令）调用的选择器 */
export function openBoardPicker(
  app: App,
  boards: BoardStore,
  openBoard: (path: string) => void
): void {
  new BoardPickerModal(app, boards, openBoard).open();
}
