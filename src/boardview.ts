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
  parseBoardPriority,
  withBoardPriority,
} from "./boards";
import { MemoStore } from "./store";
import type { Memo } from "./types";
import { fmtDate, stripMemoTags } from "./parser";
import { openDuePicker } from "./duepicker";
import { closeAllPopovers, openPopover } from "./popover";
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

const COLUMN_COLORS = [
  "var(--color-purple)",
  "var(--color-blue)",
  "var(--color-yellow)",
  "var(--color-green)",
  "var(--color-pink)",
  "var(--color-cyan)",
];

const PRIORITY_OPTIONS: Array<{ value: BoardPriority; label: string }> = [
  { value: "high", label: "高优先级" },
  { value: "medium", label: "中优先级" },
  { value: "low", label: "低优先级" },
  { value: "none", label: "无优先级" },
];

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
  raw: string | null;
  system: boolean;
}

interface ComposerHandle {
  column: string;
  el: HTMLElement;
  input: HTMLInputElement;
  close: () => void;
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
  private drag: DragInfo | null = null;
  private dropLine: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, boards: BoardStore, memos: MemoStore, boardPath: string) {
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
    this.hideDropLine();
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

  /** 把 Memoria 里的所有任务实时铺成「待办 / 已完成」两列 */
  private buildInboxBoard(): Board {
    const tasks: ParsedTask[] = [];
    for (const memo of this.memos.getAll()) tasks.push(...parseTasks(memo));
    const todo: BoardCard[] = [];
    const done: BoardCard[] = [];
    // 已完成列只放最近 7 天的，避免把历年已完成任务全铺出来；
    // 老任务如果刚被勾选，所在文件 mtime 是新的，也算“最近完成”。
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const task of tasks) {
      if (task.checked) {
        const memoFile = this.app.vault.getAbstractFileByPath(task.memo.file);
        const mtime = memoFile instanceof TFile ? memoFile.stat.mtime : 0;
        if (task.memo.datetime.getTime() < cutoff && mtime < cutoff) continue;
      }
      (task.checked ? done : todo).push(this.taskCard(task));
    }
    const cmp = (a: BoardCard, b: BoardCard) => compareTasks(a.sourceTask!, b.sourceTask!);
    todo.sort(cmp);
    done.sort(cmp);
    return {
      path: INBOX_BOARD_PATH,
      name: INBOX_BOARD_NAME,
      doneColumn: INBOX_DONE_COLUMN,
      system: true,
      columns: [
        { name: INBOX_TODO_COLUMN, cards: todo },
        { name: INBOX_DONE_COLUMN, cards: done },
      ],
    };
  }

  /** 今天 / 本周 / 收藏：直接铺 Memoria 对应视图里的内容。
   *   一条 memo 里有任务就铺任务卡，否则铺一张笔记卡。 */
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
    memos.sort((a, b) => b.datetime.getTime() - a.datetime.getTime());
    const cards: BoardCard[] = [];
    for (const memo of memos) {
      const tasks = parseTasks(memo);
      if (tasks.length) cards.push(...tasks.map((task) => this.taskCard(task)));
      else cards.push(this.memoCard(memo));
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
    const lines = text
      .split("\n")
      .map((line) => line.replace(/\s+$/, ""))
      .filter((line) => line.trim().length > 0);
    const first = (lines.shift() ?? memo.time)
      .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, "")
      .replace(/^\s*[-*+]\s+/, "")
      .trim();
    return {
      type: "note",
      raw: first || memo.time,
      checked: false,
      body: lines.slice(0, 4),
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
      this.headSig = "";
      this.colRefs.clear();
      this.ghostEl = null;
    }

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
      btn.addEventListener("click", () => this.openPicker());
      return;
    }

    this.headEl.removeClass("memoria-hidden");
    this.renderHeader(board);
    this.renderColumns(board);
  }

  private openPicker(): void {
    new BoardPickerModal(this.app, this.boards, (path) => {
      if (path !== this.boardPath) this.resetBoardDom();
      this.boardPath = path;
      this.render();
      this.refreshTabTitle();
      this.app.workspace.trigger("layout-change");
    }).open();
  }

  /** Obsidian 没有公开 updateHeader 的类型，但运行时存在 */
  private refreshTabTitle(): void {
    (this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
  }

  private inboxViewLabel(): string {
    if (this.inboxView === "today") return "今天";
    if (this.inboxView === "week") return "本周";
    if (this.inboxView === "starred") return "收藏";
    return "默认收件箱";
  }

  private inboxTabCount(key: InboxView): number {
    if (key === "todo") {
      let n = 0;
      for (const memo of this.memos.getAll()) {
        n += parseTasks(memo).filter((task) => !task.checked).length;
      }
      return n;
    }
    return this.buildMemoBoard(key).columns[0]?.cards.length ?? 0;
  }

  private renderHeader(board: Board): void {
    const head = this.headEl!;
    const total = board.columns.reduce((n, c) => n + c.cards.length, 0);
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
      counts,
    ]);
    if (sig === this.headSig) return;
    this.headSig = sig;

    head.empty();
    const titleWrap = head.createDiv({ cls: "memoria-board-title-wrap" });
    titleWrap.createDiv({
      cls: "memoria-board-eyebrow",
      text: board.system ? `MEMORIA · ${this.inboxViewLabel()}` : "MEMORIA · 看板",
    });
    const line = titleWrap.createDiv({ cls: "memoria-board-title-line" });
    line.createSpan({ cls: "memoria-board-title", text: board.name });
    const isNoteView = board.system && this.inboxView !== "todo";
    line.createSpan({
      cls: "memoria-board-sub",
      text: board.system
        ? `${total} 条${isNoteView ? "记录" : "任务"} · 与 Memoria 笔记${
            isNoteView ? "同步" : "自动同步"
          }`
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
    switchBtn.addEventListener("click", () => this.openPicker());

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

  private columnSig(board: Board, col: BoardColumn): string {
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
      col.name,
      board.doneColumn === col.name ? "D" : "",
      parts.join("\u0003"),
    ].join("\u0004");
  }

  private renderColumns(board: Board): void {
    const wrap = this.colsEl!;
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
      const sig = this.columnSig(board, col);
      if (ref.sig !== sig) {
        this.rebuildColumn(board, col, index, ref);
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
    index: number,
    ref: ColumnRefs
  ): void {
    const scrollTop = ref.cards.scrollTop;

    // 快捷输入框是常驻节点：先摘下来，重画完再原样放回去
    const composer = this.composer?.column === col.name ? this.composer : null;
    const input = composer?.input ?? null;
    const hadFocus = !!input && activeDocument.activeElement === input;
    const caret = input?.selectionStart ?? null;
    composer?.el.remove();

    ref.el.style.setProperty(
      "--board-col-color",
      COLUMN_COLORS[index % COLUMN_COLORS.length]
    );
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
      if (col.name === INBOX_DONE_COLUMN) return "勾选完成的任务会出现在这里";
      return "没有待办任务";
    }
    if (board.doneColumn === col.name) return "勾选完成的任务会移到这里";
    return "把卡片拖到这里，或在下方添加";
  }

  private buildColumnHead(head: HTMLElement, board: Board, col: BoardColumn): void {
    head.empty();
    head.createSpan({ cls: "memoria-board-col-dot" });
    head.createSpan({ cls: "memoria-board-col-name", text: col.name });
    head.createSpan({ cls: "memoria-board-col-count", text: String(col.cards.length) });
    if (board.doneColumn === col.name) {
      head.createSpan({
        cls: "memoria-board-done-tag",
        text: board.system ? "近 7 天" : "完成列",
      });
    }
    const canAdd = this.canAddToColumn(board, col);
    if (!canAdd && board.system) return;
    const actions = head.createDiv({ cls: "memoria-board-col-actions" });
    if (canAdd) {
      const addBtn = actions.createEl("button", {
        cls: "memoria-board-col-add",
        attr: { type: "button", "aria-label": "添加卡片", title: "添加卡片" },
      });
      setIcon(addBtn, "plus");
      addBtn.addEventListener("click", () => this.openComposer(col.name));
    }
    if (!board.system) {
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
    const btn = foot.createEl("button", {
      cls: "memoria-board-col-addrow",
      attr: { type: "button" },
    });
    setIcon(btn.createSpan({ cls: "memoria-board-col-addrow-icon" }), "plus");
    btn.createSpan({ text: board.system ? "添加任务" : "添加卡片" });
    btn.addEventListener("click", () => this.openComposer(col.name));
  }

  private canAddToColumn(board: Board, col: BoardColumn): boolean {
    // 默认收件箱的「已完成」是只读镜像，不能直接往里加
    return !(board.system && col.name === INBOX_DONE_COLUMN);
  }

  private showColumnMenu(evt: MouseEvent, board: Board, column: string): void {
    const menu = new Menu();
    menu.addItem((i) =>
      i
        .setTitle("重命名列")
        .setIcon("pencil")
        .onClick(() =>
          new PromptModal(this.app, "重命名列", column, (value) => {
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
    menu.addItem((i) =>
      i
        .setTitle("左移一列")
        .setIcon("arrow-left")
        .onClick(() => void this.boards.moveColumn(board.path, column, -1).then(() => this.render()))
    );
    menu.addItem((i) =>
      i
        .setTitle("右移一列")
        .setIcon("arrow-right")
        .onClick(() => void this.boards.moveColumn(board.path, column, 1).then(() => this.render()))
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
      const drag = this.drag;
      if (!drag || !e.dataTransfer) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      el.addClass("is-drop-target");
      // 默认收件箱只有「拖到已完成 = 勾选」，不需要落点指示
      if (!drag.system) this.showDropLine(ref, this.dropIndex(ref, e.clientY));
    });
    el.addEventListener("dragleave", (e) => {
      const next = e.relatedTarget;
      if (next instanceof Node && el.contains(next)) return;
      el.removeClass("is-drop-target");
      if (this.dropLine?.parentElement === ref.cards) this.hideDropLine();
    });
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      el.removeClass("is-drop-target");
      const drag = this.drag;
      const toIndex = this.dropIndex(ref, e.clientY);
      this.hideDropLine();
      if (!drag) return;
      const board = this.getBoard();
      if (!board || board.path !== drag.path) return;
      const column = ref.el.dataset.column ?? "";

      if (board.system) {
        const sourceCards =
          this.buildInboxBoard().columns.find((c) => c.name === drag.from)?.cards ?? [];
        const source = drag.raw
          ? sourceCards.find((card) => card.raw === drag.raw)
          : sourceCards[drag.index];
        if (!source?.sourceTask) return;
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

  private endDrag(): void {
    this.drag = null;
    this.hideDropLine();
    for (const ref of this.colRefs.values()) ref.el.removeClass("is-drop-target");
  }

  /* ---------------- 快捷添加 ---------------- */

  private openComposer(column: string): void {
    const ref = this.colRefs.get(column);
    if (!ref) return;
    if (this.composer) {
      if (this.composer.column === column) {
        this.composer.input.focus();
        return;
      }
      this.composer.close();
    }
    const board = this.getBoard();
    if (!board) return;

    const el = ref.el.createDiv({ cls: "memoria-board-composer" });
    const quick = el.createDiv({ cls: "memoria-board-quickadd" });
    const input = quick.createEl("input", {
      type: "text",
      cls: "memoria-board-quickadd-input",
      attr: {
        placeholder: board.system ? "添加任务" : "添加卡片",
        "aria-label": board.system ? "添加任务" : "添加卡片",
      },
    });
    const tools = quick.createDiv({ cls: "memoria-board-quickadd-tools" });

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
      if (activeDocument.activeElement !== input) return;
      evt.preventDefault();
      evt.stopPropagation();
      close();
    };
    activeDocument.addEventListener("pointerdown", onPointerDown, true);
    activeDocument.addEventListener("keydown", onKeyDown, true);

    const save = () => {
      const title = input.value.trim();
      if (!title) {
        close();
        return;
      }
      const current = this.getBoard();
      if (!current) return;
      const token = due ? formatDueToken(due, dueTime, null, reminder, repeat) : "";
      const raw = withBoardPriority(
        [title, token].filter(Boolean).join(" ").trim(),
        priority
      );
      const op = current.system
        ? this.memos.addMemo(`- [ ] ${raw}`)
        : this.boards.addCard(current.path, column, "task", raw, []);
      void op
        .then(() => {
          // 连续录入：清空输入框但保持打开
          input.value = "";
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
        e.preventDefault();
        save();
      }
    });

    ref.el.insertBefore(el, ref.foot);
    ref.el.addClass("has-composer");
    this.composer = { column, el, input, close };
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

  private renderCard(
    parent: HTMLElement,
    board: Board,
    column: string,
    card: BoardCard,
    index: number
  ): void {
    const el = parent.createDiv({ cls: `memoria-board-card is-${card.type}` });
    if (card.type === "task" && card.checked) el.addClass("is-done");
    const parsed = parseBoardPriority(card.raw);
    const meta = parseTaskRaw(parsed.raw);
    const title =
      card.type === "task" ? stripDueMarkers(parsed.raw).trim() : parsed.raw;

    el.tabIndex = 0;
    el.setAttribute("role", "button");
    el.setAttribute("aria-label", title || "卡片");

    const open = () => {
      if (card.sourceTask) {
        this.openInboxTaskModal(card.sourceTask);
        return;
      }
      if (card.sourceMemo) {
        this.openMemo(card.sourceMemo);
        return;
      }
      this.openCardModal(column, card, card.type);
    };

    const draggable = !board.system || this.inboxView === "todo";
    el.draggable = draggable;
    if (draggable) {
      el.addEventListener("dragstart", (e) => {
        this.drag = {
          path: board.path,
          from: column,
          index,
          raw: card.sourceTask?.rawText ?? null,
          system: Boolean(board.system),
        };
        e.dataTransfer?.setData("text/plain", JSON.stringify(this.drag));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        el.addClass("is-dragging");
      });
      el.addEventListener("dragend", () => {
        el.removeClass("is-dragging");
        this.endDrag();
      });
    }
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target !== el) return;
      e.preventDefault();
      open();
    });

    const top = el.createDiv({ cls: "memoria-board-card-top" });
    if (card.sourceTask || card.sourceMemo || !board.system) {
      const del = el.createEl("button", {
        cls: "memoria-board-card-del",
        attr: { type: "button", "aria-label": "删除卡片", title: "删除" },
      });
      setIcon(del, "trash-2");
      del.draggable = false;
      del.tabIndex = -1;
      del.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.deleteCard(board, column, card);
      });
    }
    if (card.type === "task") {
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
    } else {
      setIcon(top.createSpan({ cls: "memoria-board-note-icon" }), "file-text");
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
    top.createDiv({ cls: "memoria-board-card-title", text: title });

    if (card.type === "task" && (meta.due || meta.reminder || meta.repeat)) {
      const chips = el.createDiv({ cls: "memoria-board-card-chips" });
      if (meta.due) {
        const offset = dueDayOffset(meta.due);
        const chip = chips.createSpan({
          cls: "memoria-board-chip is-due",
          text: `📅 ${formatDueDay(meta.due)}${meta.dueTime ? ` ${meta.dueTime}` : ""}`,
        });
        if (!card.checked && offset !== null) {
          if (offset < 0) chip.addClass("is-overdue");
          else if (offset === 0) chip.addClass("is-today");
        }
      }
      if (meta.reminder) {
        chips.createSpan({
          cls: "memoria-board-chip",
          text: `🔔 ${shortReminder(meta.reminder)}`,
        });
      }
      if (meta.repeat) {
        chips.createSpan({
          cls: "memoria-board-chip",
          text: `🔁 ${shortRepeat(meta.repeat)}`,
        });
      }
    }
    if (card.type === "note" && card.body.length) {
      el.createDiv({
        cls: "memoria-board-card-excerpt",
        text: card.body.slice(0, 2).join(" ").slice(0, 90),
      });
    }
    if (card.sourceTask || card.sourceMemo) {
      const foot = el.createDiv({ cls: "memoria-board-card-foot" });
      const src = card.sourceTask?.memo ?? card.sourceMemo!;
      foot.createSpan({
        cls: "memoria-board-card-src",
        text: `${src.date} ${src.time}`,
      });
    }
  }

  private openCardModal(
    column: string,
    card: BoardCard | null,
    type: "task" | "note"
  ): void {
    const board = this.getBoard();
    if (!board) return;
    new CardEditorModal(this.app, boardCardAdapter(this.boards, board, column, card, type), () =>
      this.render()
    ).open();
  }

  private openInboxTaskModal(task: ParsedTask | null): void {
    new CardEditorModal(this.app, inboxTaskAdapter(this.memos, task), () => this.render()).open();
  }

  /** 笔记卡：回到 Memoria 主视图，并定位到这条笔记所在日期 */
  private openMemo(memo: Memo): void {
    const plugin = (
      this.app as unknown as {
        plugins?: {
          plugins?: Record<string, { activateView?: () => Promise<void> }>;
        };
      }
    ).plugins?.plugins?.["memoria"];
    void (async () => {
      try {
        if (!plugin?.activateView) {
          const file = this.app.vault.getAbstractFileByPath(memo.file);
          if (file instanceof TFile) {
            await this.app.workspace.getLeaf("tab").openFile(file);
          }
          return;
        }
        await plugin.activateView();
        const leaf = this.app.workspace.getLeavesOfType("memoria-view")[0];
        const view = leaf?.view as unknown as {
          focusOnDate?: (date: string) => void;
        };
        view?.focusOnDate?.(memo.date);
      } catch (e: unknown) {
        new Notice(String((e as Error)?.message ?? e));
      }
    })();
  }
}

/* ============================ 看板选择 / 新建 ============================ */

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
  /** 底部只读显示的所属列 */
  columnLabel: string;
  allowTypeToggle: boolean;
  deletable: boolean;
  initial: EditorState;
  persist: (state: EditorState) => Promise<void>;
  remove: () => Promise<void>;
}

function buildCardRaw(state: EditorState): string {
  const title = state.title.trim();
  if (state.type !== "task") return title;
  const token = state.due
    ? formatDueToken(state.due, state.time, null, state.reminder, state.repeat)
    : "";
  return withBoardPriority(token ? `${title} ${token}` : title, state.priority);
}

function cleanBody(body: string[]): string[] {
  return body.map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim().length > 0);
}

function boardCardAdapter(
  boards: BoardStore,
  board: Board,
  column: string,
  card: BoardCard | null,
  type: "task" | "note"
): EditorAdapter {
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
    due: meta?.due ?? null,
    time: meta?.dueTime ?? null,
    reminder: meta?.reminder ?? null,
    repeat: meta?.repeat ?? null,
    priority: parsed.priority,
    checked: card?.checked ?? false,
  };
  return {
    columnLabel: column || "收件箱",
    allowTypeToggle: true,
    deletable: Boolean(card),
    initial,
    persist: async (state) => {
      const raw = buildCardRaw(state);
      if (!raw) throw new Error("标题不能为空");
      const body = cleanBody(state.body);
      if (card) {
        await boards.saveCardByRef(
          board.path,
          column,
          card,
          { type: state.type, raw, body, checked: state.type === "task" ? state.checked : false },
          { applyChecked: state.type === "task" && state.checked !== card.checked }
        );
      } else {
        await boards.addCard(board.path, column, state.type, raw, body);
        if (state.type === "task" && state.checked) {
          await boards.setCardChecked(board.path, raw, true);
        }
      }
    },
    remove: async () => {
      if (!card) return;
      await boards.deleteCardByRef(board.path, column, card);
    },
  };
}

function inboxTaskAdapter(memos: MemoStore, task: ParsedTask | null): EditorAdapter {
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
    deletable: Boolean(task),
    initial,
    persist: async (state) => {
      const raw = buildCardRaw(state);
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

class CardEditorModal extends Modal {
  private adapter: EditorAdapter;
  private onSaved: () => void;
  private state: EditorState;
  private dirty = false;
  private skipSave = false;
  private saving = false;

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

    const closeBtn = top.createEl("button", {
      cls: "memoria-card-editor-icon-btn",
      attr: { type: "button", "aria-label": "保存并关闭", title: "保存并关闭" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.close());

    const syncTypeControls = () => {
      const isTask = this.state.type === "task";
      check.toggleClass("memoria-hidden", !isTask);
      dateBtn.toggleClass("memoria-hidden", !isTask);
      extra.toggleClass("memoria-hidden", !isTask);
    };
    syncTypeControls();

    /* ---------------- 中间：标题 + 正文 ---------------- */
    const title = contentEl.createEl("textarea", {
      cls: "memoria-card-editor-title",
      attr: { placeholder: "标题", "aria-label": "标题", rows: "1" },
    });
    title.value = this.state.title;
    const autosize = (el: HTMLTextAreaElement) => {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    };
    title.addEventListener("input", () => {
      this.state.title = title.value;
      this.dirty = true;
      autosize(title);
    });
    title.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        // 标题只占一行：回车直接跳到正文
        e.preventDefault();
        body.focus();
      }
    });

    const body = contentEl.createEl("textarea", {
      cls: "memoria-card-editor-body",
      attr: { placeholder: "补充说明…" },
    });
    body.value = this.state.body.join("\n");
    body.addEventListener("input", () => {
      this.state.body = body.value.split(/\r?\n/);
      this.dirty = true;
      autosize(body);
    });

    contentEl.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        this.close();
      }
    });

    /* ---------------- 底部：所属列（只读） + 更多 ---------------- */
    const foot = contentEl.createDiv({ cls: "memoria-card-editor-foot" });
    const list = foot.createDiv({ cls: "memoria-card-editor-list" });
    setIcon(list.createSpan({ cls: "memoria-card-editor-list-icon" }), "inbox");
    list.createSpan({ text: this.adapter.columnLabel });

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
      menu.addSeparator();
      menu.addItem((item) =>
        item.setTitle("保存并关闭").setIcon("check").onClick(() => this.close())
      );
      menu.showAtMouseEvent(evt);
    });

    window.setTimeout(() => {
      title.focus();
      const len = title.value.length;
      title.setSelectionRange(len, len);
      autosize(title);
      autosize(body);
    }, 0);
  }

  onClose(): void {
    const empty = this.state.title.trim().length === 0;
    const shouldSave = this.dirty && !this.skipSave && !this.saving && !empty;
    closeAllPopovers();
    this.contentEl.empty();
    if (this.dirty && empty && !this.skipSave) {
      new Notice("标题为空，本次修改未保存");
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

  constructor(app: App, title: string, desc: string, confirm: () => void) {
    super(app);
    this.titleText = title;
    this.desc = desc;
    this.confirm = confirm;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: this.titleText });
    contentEl.createEl("p", { text: this.desc, cls: "memoria-confirm-desc" });
    const foot = contentEl.createDiv({ cls: "memoria-board-modal-foot" });
    const cancel = foot.createEl("button", { text: "取消" });
    cancel.addEventListener("click", () => this.close());
    const ok = foot.createEl("button", { cls: "mod-warning", text: "删除" });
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
