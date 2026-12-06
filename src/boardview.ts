// ================= Memoria+ 看板视图 =================
// 主区域多列看板：自建看板 / 自定义列 / 任务卡 + 笔记卡 / 拖拽换列。
// 数据全部读写 Memoria/Boards/*.md，不依赖 kanban 插件。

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
import { Board, BoardCard, BoardPriority, BoardStore, INBOX_BOARD_PATH, INBOX_BOARD_NAME, INBOX_TODO_COLUMN, INBOX_DONE_COLUMN, parseBoardPriority, withBoardPriority } from "./boards";
import { MemoStore } from "./store";
import type { Memo } from "./types";
import { fmtDate, stripMemoTags } from "./parser";
import { openDuePicker } from "./duepicker";
import {
  ParsedTask,
  compareTasks,
  formatDueToken,
  parseTaskRaw,
  parseTasks,
  stripDueMarkers,
} from "./tasks";

export const VIEW_TYPE_MEMORIA_BOARD = "memoria-board-view";

type InboxView = "todo" | "today" | "week" | "starred";

const COLUMN_COLORS = ["#8a6cf0", "#4f8ef7", "#df9b3a", "#46b389", "#e0648a", "#7a8ca8"];

const PRIORITY_OPTIONS: Array<{ value: BoardPriority; label: string }> = [
  { value: "high", label: "高优先级" },
  { value: "medium", label: "中优先级" },
  { value: "low", label: "低优先级" },
  { value: "none", label: "无优先级" },
];

function formatShortDate(date: string | null): string {
  if (!date) return "";
  const now = new Date();
  const today = fmtDate(now);
  if (date === today) return "今天";
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (date === fmtDate(tomorrow)) return "明天";
  return date.slice(5).replace("-", "/");
}

function formatMonthDay(date: string | null): string {
  if (!date) return "日期";
  const [, month, day] = date.split("-");
  return `${Number(month)}月${Number(day)}日`;
}

function openPriorityPicker(
  anchor: HTMLElement,
  value: BoardPriority,
  onChange: (priority: BoardPriority) => void
): void {
  document.querySelectorAll(".memoria-priority-popover").forEach((el) => el.remove());
  document.querySelectorAll(".memoria-dp").forEach((el) => el.remove());
  const pop = document.body.createDiv({ cls: "memoria-priority-popover" });
  for (const option of PRIORITY_OPTIONS) {
    const btn = pop.createEl("button", {
      cls: `memoria-priority-option is-${option.value}`,
      attr: { type: "button" },
    });
    const flag = btn.createSpan({ cls: "memoria-priority-flag" });
    setIcon(flag, "flag");
    btn.createSpan({ cls: "memoria-priority-label", text: option.label });
    btn.toggleClass("is-active", option.value === value);
    btn.addEventListener("click", () => {
      onChange(option.value);
      cleanup();
    });
  }
  const rect = anchor.getBoundingClientRect();
  const width = 154;
  pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
  pop.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - 190)}px`;

  let removeOutside: (() => void) | null = null;
  const cleanup = () => {
    removeOutside?.();
    pop.remove();
  };
  const onPointerDown = (evt: PointerEvent) => {
    const target = evt.target instanceof Node ? evt.target : null;
    if (target && pop.contains(target)) return;
    cleanup();
  };
  document.addEventListener("pointerdown", onPointerDown, true);
  removeOutside = () => document.removeEventListener("pointerdown", onPointerDown, true);
  const onKeyDown = (evt: KeyboardEvent) => {
    if (evt.key === "Escape") cleanup();
  };
  document.addEventListener("keydown", onKeyDown, true);
  const oldRemove = removeOutside;
  removeOutside = () => {
    oldRemove?.();
    document.removeEventListener("keydown", onKeyDown, true);
  };
}


export class MemoriaBoardView extends ItemView {
  private boards: BoardStore;
  private memos: MemoStore;
  boardPath: string;
  private inboxView: InboxView = "todo";
  private unsubscribe: (() => void) | null = null;
  private memosUnsub: (() => void) | null = null;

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

  private render(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("memoria-board-root");

    const board = this.getBoard();
    if (!board) {
      const empty = root.createDiv({ cls: "memoria-board-empty" });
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

    this.renderHeader(root, board);
    this.renderColumns(root, board);
  }

  private openPicker(): void {
    new BoardPickerModal(this.app, this.boards, (path) => {
      this.boardPath = path;
      this.render();
      // 让标签页标题跟上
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

  private renderInboxTabs(parent: HTMLElement): void {
    const tabs = parent.createDiv({ cls: "memoria-board-tabs" });
    const items: Array<{ key: InboxView; label: string }> = [
      { key: "todo", label: "待办" },
      { key: "today", label: "今天" },
      { key: "week", label: "本周" },
      { key: "starred", label: "收藏" },
    ];
    for (const item of items) {
      const tab = tabs.createEl("button", {
        cls: "memoria-board-tab",
        text: item.label,
      });
      const count = this.inboxTabCount(item.key);
      if (count > 0) {
        tab.createSpan({
          cls: "memoria-board-tab-count",
          text: String(count),
        });
      }
      if (this.inboxView === item.key) tab.addClass("is-active");
      tab.addEventListener("click", () => {
        if (this.inboxView === item.key) return;
        this.inboxView = item.key;
        this.render();
        this.app.workspace.requestSaveLayout();
      });
    }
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

  private renderHeader(root: HTMLElement, board: Board): void {
    const head = root.createDiv({ cls: "memoria-board-header" });
    const titleWrap = head.createDiv({ cls: "memoria-board-title-wrap" });
    titleWrap.createDiv({
      cls: "memoria-board-eyebrow",
      text: board.system
        ? `MEMORIA · ${this.inboxViewLabel()}`
        : "MEMORIA · 看板",
    });
    const line = titleWrap.createDiv({ cls: "memoria-board-title-line" });
    line.createSpan({ cls: "memoria-board-title", text: board.name });
    const total = board.columns.reduce((n, c) => n + c.cards.length, 0);
    const isNoteView = board.system && this.inboxView !== "todo";
    line.createSpan({
      cls: "memoria-board-sub",
      text: board.system
        ? `${total} 条${isNoteView ? "记录" : "任务"} · 与 Memoria 笔记${
            isNoteView ? "同步" : "自动同步"
          }`
        : `${total} 张卡片 · ${board.columns.length} 列`,
    });
    if (board.system) this.renderInboxTabs(titleWrap);

    const tools = head.createDiv({ cls: "memoria-board-tools" });
    const switchBtn = tools.createEl("button", {
      cls: "memoria-board-btn memoria-board-icon-btn",
      attr: { "aria-label": "切换看板" },
    });
    setIcon(switchBtn, "layout-dashboard");
    switchBtn.addEventListener("click", () => this.openPicker());

    if (board.system) return;

    const more = tools.createEl("button", {
      cls: "memoria-board-btn memoria-board-icon-btn",
      attr: { "aria-label": "更多" },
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

  private renderColumns(root: HTMLElement, board: Board): void {
    const wrap = root.createDiv({ cls: "memoria-board-columns" });
    board.columns.forEach((col, colIndex) => {
      const colEl = wrap.createDiv({ cls: "memoria-board-col" });
      colEl.dataset.column = col.name;
      colEl.style.setProperty("--board-col-color", COLUMN_COLORS[colIndex % COLUMN_COLORS.length]);
      const head = colEl.createDiv({ cls: "memoria-board-col-head" });
      head.createSpan({ cls: "memoria-board-col-dot" });
      head.createSpan({ cls: "memoria-board-col-name", text: col.name });
      head.createSpan({ cls: "memoria-board-col-count", text: String(col.cards.length) });
      if (board.doneColumn === col.name) {
        head.createSpan({
          cls: "memoria-board-done-tag",
          text: board.system ? "近 7 天" : "完成列",
        });
      }
      if (!board.system || col.name === INBOX_TODO_COLUMN) {
        const actions = head.createDiv({ cls: "memoria-board-col-actions" });
        const addBtn = actions.createSpan({
          cls: "memoria-board-col-add",
          text: "+",
          attr: { "aria-label": "添加卡片" },
        });
        addBtn.addEventListener("click", () => this.openComposer(colEl, board, col.name));
        if (!board.system) {
          const menuBtn = actions.createSpan({ text: "⋯", attr: { "aria-label": "列操作" } });
          menuBtn.addEventListener("click", (evt) => this.showColumnMenu(evt, board, col.name));
        }
      }

      const cardsEl = colEl.createDiv({ cls: "memoria-board-cards" });
      col.cards.forEach((card, index) => this.renderCard(cardsEl, board, col.name, card, index));

      if (board.system && !col.cards.length && this.inboxView !== "todo") {
        colEl.createDiv({
          cls: "memoria-board-col-empty",
          text:
            this.inboxView === "today"
              ? "今天还没有记录"
              : this.inboxView === "week"
                ? "本周还没有记录"
                : "还没有收藏的笔记",
        });
      }

      colEl.addEventListener("dragover", (e) => {
        if (!e.dataTransfer?.types.includes("text/plain")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        colEl.addClass("is-drop-target");
      });
      colEl.addEventListener("dragleave", (e) => {
        if (e.target === colEl) colEl.removeClass("is-drop-target");
      });
      colEl.addEventListener("drop", (e) => {
        colEl.removeClass("is-drop-target");
        const raw = e.dataTransfer?.getData("text/plain");
        if (!raw) return;
        e.preventDefault();
        try {
          const data = JSON.parse(raw) as {
            path: string;
            from: string;
            index: number;
            raw?: string | null;
          };
          if (data.path !== board.path) return;
          if (board.system) {
            const sourceCards =
              this.buildInboxBoard().columns.find((c) => c.name === data.from)?.cards ?? [];
            const source = data.raw
              ? sourceCards.find((card) => card.raw === data.raw)
              : sourceCards[data.index];
            if (!source?.sourceTask) return;
            const targetDone = col.name === INBOX_DONE_COLUMN;
            if (source.checked !== targetDone) {
              void this.memos
                .setTaskChecked(source.sourceTask.memo, source.raw, targetDone)
                .then(() => this.render())
                .catch((err: unknown) =>
                  new Notice(String((err as Error)?.message ?? err))
                );
            }
            return;
          }
          const cardEls = Array.from(
            cardsEl.querySelectorAll<HTMLElement>(".memoria-board-card")
          );
          let toIndex = cardEls.length;
          for (let i = 0; i < cardEls.length; i++) {
            const r = cardEls[i].getBoundingClientRect();
            if (e.clientY < r.top + r.height / 2) {
              toIndex = i;
              break;
            }
          }
          let targetIndex = toIndex;
          if (data.from === col.name && data.index < toIndex) targetIndex--;
          void this.boards
            .moveCard(board.path, data.from, data.index, col.name, targetIndex)
            .then(() => this.render());
        } catch {
          // 非本插件拖拽数据
        }
      });
    });

    if (!board.columns.length) {
      const empty = wrap.createDiv({ cls: "memoria-board-empty" });
      empty.createDiv({ cls: "memoria-board-empty-title", text: "这块看板还没有列" });
      const btn = empty.createEl("button", { cls: "memoria-board-btn", text: "添加第一列" });
      btn.addEventListener("click", () => this.promptAddColumn(board));
    }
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

  /** 列头 + 快速新建：只输入标题；日期/优先级在这里选，正文点开卡片再写 */
  private openComposer(colEl: HTMLElement, board: Board, column: string): void {
    colEl.querySelector(".memoria-board-composer")?.remove();
    const composer = colEl.createDiv({ cls: "memoria-board-composer" });
    const cardsEl = colEl.querySelector<HTMLElement>(".memoria-board-cards");
    if (cardsEl) colEl.insertBefore(composer, cardsEl);

    const quick = composer.createDiv({ cls: "memoria-board-quickadd" });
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
      attr: { type: "button", "aria-label": "设置日期" },
    });
    const paintDue = () => {
      dueBtn.empty();
      const icon = dueBtn.createSpan({ cls: "memoria-board-quickadd-icon" });
      setIcon(icon, "calendar");
      if (due) {
        dueBtn.createSpan({
          cls: "memoria-board-quickadd-date",
          text: formatShortDate(due),
        });
      }
      dueBtn.toggleClass("is-set", Boolean(due));
    };
    paintDue();
    dueBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      document.querySelectorAll(".memoria-priority-popover").forEach((el) => el.remove());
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

    let priorityBtn: HTMLButtonElement | null = null;
    const paintPriority = () => {
      if (!priorityBtn) return;
      priorityBtn.empty();
      const icon = priorityBtn.createSpan({ cls: "memoria-board-quickadd-icon" });
      setIcon(icon, "flag");
      priorityBtn.className = "memoria-board-quickadd-btn";
      if (priority !== "none") priorityBtn.addClass(`is-${priority}`);
      priorityBtn.setAttribute(
        "aria-label",
        priority === "none" ? "设置优先级" : `优先级：${priority}`
      );
    };
    if (!priorityBtn) {
      priorityBtn = tools.createEl("button", {
        cls: "memoria-board-quickadd-btn",
        attr: { type: "button", "aria-label": "设置优先级" },
      });
    }
    paintPriority();
    priorityBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      openPriorityPicker(priorityBtn!, priority, (value) => {
        priority = value;
        paintPriority();
        input.focus();
      });
    });

    let removeOutside: (() => void) | null = null;
    const close = () => {
      removeOutside?.();
      composer.remove();
    };
    const onPointerDown = (evt: PointerEvent) => {
      const target = evt.target instanceof Element ? evt.target : null;
      if (
        target &&
        (composer.contains(target) ||
          target.closest(".memoria-dp, .memoria-priority-popover"))
      ) {
        return;
      }
      if (!input.value.trim()) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    removeOutside = () => document.removeEventListener("pointerdown", onPointerDown, true);

    const save = () => {
      const title = input.value.trim();
      if (!title) {
        close();
        return;
      }
      const token = due ? formatDueToken(due, dueTime, null, reminder, repeat) : "";
      const raw = withBoardPriority(
        [title, token].filter(Boolean).join(" ").trim(),
        priority
      );
      const op = board.system
        ? this.memos.addMemo(`- [ ] ${raw}`)
        : this.boards.addCard(board.path, column, "task", raw, []);
      void op
        .then(() => {
          this.render();
          this.reopenComposer(column);
        })
        .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        save();
      }
    });
    window.setTimeout(() => input.focus(), 0);
  }

  private reopenComposer(column: string, attempt = 0): void {
    window.setTimeout(() => {
      const board = this.getBoard();
      if (!board) return;
      const colEl = Array.from(
        this.contentEl.querySelectorAll<HTMLElement>(".memoria-board-col")
      ).find((el) => el.dataset.column === column);
      if (!colEl) {
        if (attempt < 2) this.reopenComposer(column, attempt + 1);
        return;
      }
      this.openComposer(colEl, board, column);
      // Memoria / BoardStore 的 onChange 可能在本轮渲染后再补一次 render，
      // 这里再确认一次，避免刚开出来的输入框被重画掉。
      if (attempt < 2) {
        window.setTimeout(() => {
          const live = Array.from(
            this.contentEl.querySelectorAll<HTMLElement>(".memoria-board-col")
          ).find((el) => el.dataset.column === column);
          if (!live || live.querySelector(".memoria-board-composer")) return;
          const current = this.getBoard();
          if (current) this.openComposer(live, current, column);
        }, 100);
      }
    }, attempt === 0 ? 40 : 120);
  }

  private deleteCard(
    board: Board,
    column: string,
    card: BoardCard,
    index: number
  ): void {
    const op = card.sourceTask
      ? this.memos.deleteTask(card.sourceTask.memo, card.raw)
      : card.sourceMemo
        ? this.memos.deleteMemo(card.sourceMemo)
        : board.system
          ? null
          : this.boards.deleteCard(board.path, column, index);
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
    el.draggable = !board.system || this.inboxView === "todo";
    el.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData(
        "text/plain",
        JSON.stringify({
          path: board.path,
          from: column,
          index,
          raw: card.sourceTask?.rawText ?? null,
        })
      );
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      el.addClass("is-dragging");
    });
    el.addEventListener("dragend", () => el.removeClass("is-dragging"));
    el.addEventListener("click", () => {
      if (card.sourceTask) {
        this.openInboxTaskModal(card.sourceTask);
        return;
      }
      if (card.sourceMemo) {
        this.openMemo(card.sourceMemo);
        return;
      }
      this.openCardModal(column, card, card.type);
    });

    const top = el.createDiv({ cls: "memoria-board-card-top" });
    if (card.sourceTask || card.sourceMemo || !board.system) {
      const del = el.createEl("button", {
        cls: "memoria-board-card-del",
        attr: { "aria-label": "删除卡片" },
      });
      setIcon(del, "trash-2");
      del.draggable = false;
      del.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.deleteCard(board, column, card, index);
      });
    }
    if (card.type === "task") {
      const box = top.createEl("input", { type: "checkbox", cls: "memoria-board-card-check" });
      box.checked = card.checked;
      box.addEventListener("click", (e) => e.stopPropagation());
      box.addEventListener("change", () => {
        const op = card.sourceTask
          ? this.memos.setTaskChecked(card.sourceTask.memo, card.raw, box.checked)
          : this.boards.setCardChecked(board.path, card.raw, box.checked);
        void op
          .then(() => this.render())
          .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)));
      });
    } else {
      const icon = top.createSpan({ cls: "memoria-board-note-icon" });
      setIcon(icon, "file-text");
    }
    const parsed = parseBoardPriority(card.raw);
    const meta = parseTaskRaw(parsed.raw);
    if (parsed.priority !== "none") {
      const flag = top.createSpan({
        cls: `memoria-board-card-priority is-${parsed.priority}`,
        attr: { "aria-label": PRIORITY_OPTIONS.find((p) => p.value === parsed.priority)?.label ?? "" },
      });
      setIcon(flag, "flag");
    }
    top.createDiv({
      cls: "memoria-board-card-title",
      text: card.type === "task" ? stripDueMarkers(parsed.raw).trim() : parsed.raw,
    });

    if (card.type === "task" && (meta.due || meta.reminder || meta.repeat)) {
      const chips = el.createDiv({ cls: "memoria-board-card-chips" });
      if (meta.due) {
        chips.createSpan({
          cls: "memoria-board-chip is-due",
          text: `📅 ${meta.due}${meta.dueTime ? ` ${meta.dueTime}` : ""}`,
        });
      }
      if (meta.reminder) {
        chips.createSpan({ cls: "memoria-board-chip", text: `🔔 ${meta.reminder}` });
      }
      if (meta.repeat) {
        chips.createSpan({ cls: "memoria-board-chip", text: `🔁 ${meta.repeat}` });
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
    new CardModal(this.app, this.boards, board, column, card, type, () => this.render()).open();
  }

  private openInboxTaskModal(task: ParsedTask | null): void {
    new InboxTaskModal(this.app, this.memos, task, () => this.render()).open();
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
      item.addEventListener("click", () => {
        this.close();
        this.openBoard(board.path);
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

/* ============================ 卡片编辑 ============================ */

class CardModal extends Modal {
  private boards: BoardStore;
  private board: Board;
  private originalColumn: string;
  private card: BoardCard | null;
  private type: "task" | "note";
  private state: {
    raw: string;
    body: string[];
    due: string | null;
    time: string | null;
    reminder: string | null;
    repeat: string | null;
    priority: BoardPriority;
    checked: boolean;
  };
  private onSaved: () => void;
  private dirty = false;
  private skipSave = false;
  private saving = false;

  constructor(
    app: App,
    boards: BoardStore,
    board: Board,
    column: string,
    card: BoardCard | null,
    type: "task" | "note",
    onSaved: () => void
  ) {
    super(app);
    this.boards = boards;
    this.board = board;
    this.originalColumn = column;
    this.card = card;
    this.type = card?.type ?? type;
    const priorityParsed = card
      ? parseBoardPriority(card.raw)
      : { raw: "", priority: "none" as BoardPriority };
    const meta = card ? parseTaskRaw(priorityParsed.raw) : null;
    this.state = {
      raw: card
        ? card.type === "task"
          ? stripDueMarkers(priorityParsed.raw)
          : priorityParsed.raw
        : "",
      body: card?.body ?? [],
      due: meta?.due ?? null,
      time: meta?.dueTime ?? null,
      reminder: meta?.reminder ?? null,
      repeat: meta?.repeat ?? null,
      priority: priorityParsed.priority,
      checked: card?.checked ?? false,
    };
    this.onSaved = onSaved;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("memoria-card-editor");
    this.modalEl.addClass("memoria-card-editor-shell");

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
      attr: { type: "button", "aria-label": "设置日期" },
    });
    const paintDate = () => {
      dateBtn.empty();
      const icon = dateBtn.createSpan({ cls: "memoria-card-editor-icon" });
      setIcon(icon, "calendar");
      const label = this.state.time
        ? `${formatMonthDay(this.state.due)} ${this.state.time}`
        : formatMonthDay(this.state.due);
      dateBtn.createSpan({ text: label });
      dateBtn.toggleClass("is-empty", !this.state.due);
    };
    paintDate();
    dateBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      document.querySelectorAll(".memoria-priority-popover").forEach((el) => el.remove());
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
        },
      });
    });

    const flagBtn = top.createEl("button", {
      cls: "memoria-card-editor-flag",
      attr: { type: "button", "aria-label": "优先级" },
    });
    const paintFlag = () => {
      flagBtn.className = `memoria-card-editor-flag is-${this.state.priority}`;
      flagBtn.empty();
      const icon = flagBtn.createSpan({ cls: "memoria-card-editor-icon" });
      setIcon(icon, "flag");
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
      const isTask = this.type === "task";
      check.toggleClass("memoria-hidden", !isTask);
      dateBtn.toggleClass("memoria-hidden", !isTask);
    };
    syncTypeControls();

    const title = contentEl.createEl("input", {
      type: "text",
      cls: "memoria-card-editor-title",
      attr: { placeholder: "标题", "aria-label": "标题" },
    });
    title.value = this.state.raw;
    title.addEventListener("input", () => {
      this.state.raw = title.value;
      this.dirty = true;
    });

    const body = contentEl.createEl("textarea", {
      cls: "memoria-card-editor-body",
      attr: { placeholder: "输入内容，或使用 / 快速插入" },
    });
    body.value = this.state.body.join("\n");
    body.addEventListener("input", () => {
      this.state.body = body.value.split(/\r?\n/);
      this.dirty = true;
    });

    const foot = contentEl.createDiv({ cls: "memoria-card-editor-foot" });
    const list = foot.createDiv({ cls: "memoria-card-editor-list" });
    const listIcon = list.createSpan({ cls: "memoria-card-editor-list-icon" });
    setIcon(listIcon, "inbox");
    list.createSpan({ text: this.originalColumn || "收件箱" });

    const actions = foot.createDiv({ cls: "memoria-card-editor-actions" });
    const more = actions.createEl("button", {
      cls: "memoria-card-editor-icon-btn",
      attr: { type: "button", "aria-label": "更多" },
    });
    setIcon(more, "more-horizontal");
    more.addEventListener("click", (evt) => {
      evt.stopPropagation();
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle(this.type === "task" ? "转为笔记" : "转为任务")
          .setIcon(this.type === "task" ? "file-text" : "check-square")
          .onClick(() => {
            this.type = this.type === "task" ? "note" : "task";
            this.dirty = true;
            syncTypeControls();
          })
      );
      if (this.card) {
        menu.addSeparator();
        menu.addItem((item) =>
          item
            .setTitle("删除卡片")
            .setIcon("trash")
            .onClick(() => {
              new ConfirmModal(
                this.app,
                "删除这张卡片？",
                "只删这一张，不影响其它卡片。",
                () => {
                  this.skipSave = true;
                  void this.boards
                    .deleteCard(this.board.path, this.originalColumn, this.cardIndex())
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

    window.setTimeout(() => title.focus(), 0);
  }

  private cardIndex(): number {
    const col = this.board.columns.find((c) => c.name === this.originalColumn);
    return col ? col.cards.indexOf(this.card as BoardCard) : -1;
  }

  private async persist(): Promise<void> {
    const raw = this.state.raw.trim();
    if (!raw) throw new Error("标题不能为空");
    let finalRaw = raw;
    if (this.type === "task") {
      const cleaned = stripDueMarkers(raw).trim();
      const token = this.state.due
        ? formatDueToken(
            this.state.due,
            this.state.time,
            null,
            this.state.reminder,
            this.state.repeat
          )
        : "";
      finalRaw = token ? `${cleaned} ${token}` : cleaned;
    }
    finalRaw = withBoardPriority(finalRaw, this.state.priority);
    const body = this.state.body.map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
    if (this.card) {
      await this.boards.updateCard(this.board.path, this.originalColumn, this.cardIndex(), {
        type: this.type,
        raw: finalRaw,
        body,
        checked: this.state.checked,
      });
      if (this.type === "task" && this.state.checked !== this.card.checked) {
        await this.boards.setCardChecked(this.board.path, finalRaw, this.state.checked);
      }
    } else {
      await this.boards.addCard(
        this.board.path,
        this.originalColumn,
        this.type,
        finalRaw,
        body
      );
      if (this.type === "task" && this.state.checked) {
        await this.boards.setCardChecked(this.board.path, finalRaw, true);
      }
    }
  }

  onClose(): void {
    const shouldSave =
      this.dirty && !this.skipSave && !this.saving && this.state.raw.trim().length > 0;
    document.querySelectorAll(".memoria-dp, .memoria-priority-popover").forEach((el) => el.remove());
    this.contentEl.empty();
    if (!shouldSave) return;
    this.saving = true;
    void this.persist()
      .then(() => this.onSaved())
      .catch((e: unknown) => new Notice(String((e as Error)?.message ?? e)))
      .finally(() => {
        this.saving = false;
      });
  }
}

/* ============================ 默认收件箱任务编辑 ============================ */

class InboxTaskModal extends Modal {
  private memos: MemoStore;
  private task: ParsedTask | null;
  private onSaved: () => void;
  private state: {
    raw: string;
    body: string[];
    due: string | null;
    time: string | null;
    reminder: string | null;
    repeat: string | null;
    priority: BoardPriority;
    checked: boolean;
  };
  private dirty = false;
  private skipSave = false;
  private saving = false;

  constructor(app: App, memos: MemoStore, task: ParsedTask | null, onSaved: () => void) {
    super(app);
    this.memos = memos;
    this.task = task;
    this.onSaved = onSaved;
    const parsed = task
      ? parseBoardPriority(task.rawText)
      : { raw: "", priority: "none" as BoardPriority };
    const meta = task ? parseTaskRaw(parsed.raw) : null;
    this.state = {
      raw: task ? stripDueMarkers(parsed.raw).trim() : "",
      body: task?.body ?? [],
      due: meta?.due ?? null,
      time: meta?.dueTime ?? null,
      reminder: meta?.reminder ?? null,
      repeat: meta?.repeat ?? null,
      priority: parsed.priority,
      checked: task?.checked ?? false,
    };
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("memoria-card-editor");
    this.modalEl.addClass("memoria-card-editor-shell");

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
      attr: { type: "button", "aria-label": "设置日期" },
    });
    const paintDate = () => {
      dateBtn.empty();
      const icon = dateBtn.createSpan({ cls: "memoria-card-editor-icon" });
      setIcon(icon, "calendar");
      const label = this.state.time
        ? `${formatMonthDay(this.state.due)} ${this.state.time}`
        : formatMonthDay(this.state.due);
      dateBtn.createSpan({ text: label });
      dateBtn.toggleClass("is-empty", !this.state.due);
    };
    paintDate();
    dateBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      document.querySelectorAll(".memoria-priority-popover").forEach((el) => el.remove());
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
        },
      });
    });

    const flagBtn = top.createEl("button", {
      cls: "memoria-card-editor-flag",
      attr: { type: "button", "aria-label": "优先级" },
    });
    const paintFlag = () => {
      flagBtn.className = `memoria-card-editor-flag is-${this.state.priority}`;
      flagBtn.empty();
      const icon = flagBtn.createSpan({ cls: "memoria-card-editor-icon" });
      setIcon(icon, "flag");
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

    const title = contentEl.createEl("input", {
      type: "text",
      cls: "memoria-card-editor-title",
      attr: { placeholder: "任务", "aria-label": "任务" },
    });
    title.value = this.state.raw;
    title.addEventListener("input", () => {
      this.state.raw = title.value;
      this.dirty = true;
    });

    const body = contentEl.createEl("textarea", {
      cls: "memoria-card-editor-body",
      attr: { placeholder: "输入内容，或使用 / 快速插入" },
    });
    body.value = this.state.body.join("\n");
    body.addEventListener("input", () => {
      this.state.body = body.value.split(/\r?\n/);
      this.dirty = true;
    });

    const foot = contentEl.createDiv({ cls: "memoria-card-editor-foot" });
    const list = foot.createDiv({ cls: "memoria-card-editor-list" });
    const listIcon = list.createSpan({ cls: "memoria-card-editor-list-icon" });
    setIcon(listIcon, "inbox");
    list.createSpan({ text: "收件箱" });

    const actions = foot.createDiv({ cls: "memoria-card-editor-actions" });
    const more = actions.createEl("button", {
      cls: "memoria-card-editor-icon-btn",
      attr: { type: "button", "aria-label": "更多" },
    });
    setIcon(more, "more-horizontal");
    more.addEventListener("click", (evt) => {
      evt.stopPropagation();
      const menu = new Menu();
      if (this.task) {
        menu.addItem((item) =>
          item
            .setTitle("删除任务")
            .setIcon("trash")
            .onClick(() => {
              new ConfirmModal(this.app, "删除这条任务？", "会从原笔记里删掉这一行。", () => {
                this.skipSave = true;
                void this.memos
                  .deleteTask(this.task!.memo, this.task!.rawText)
                  .then(() => {
                    this.onSaved();
                    this.close();
                  })
                  .catch((e: unknown) =>
                    new Notice(String((e as Error)?.message ?? e))
                  );
              }).open();
            })
        );
        menu.addSeparator();
      }
      menu.addItem((item) =>
        item.setTitle("保存并关闭").setIcon("check").onClick(() => this.close())
      );
      menu.showAtMouseEvent(evt);
    });

    window.setTimeout(() => title.focus(), 0);
  }

  private async persist(): Promise<void> {
    const clean = stripDueMarkers(this.state.raw).trim();
    if (!clean) throw new Error("任务不能为空");
    const token = this.state.due
      ? formatDueToken(
          this.state.due,
          this.state.time,
          null,
          this.state.reminder,
          this.state.repeat
        )
      : "";
    const finalRaw = withBoardPriority(
      token ? `${clean} ${token}` : clean,
      this.state.priority
    );
    const body = this.state.body
      .map((line) => line.replace(/\s+$/, ""))
      .filter((line) => line.trim().length > 0);
    if (this.task) {
      await this.memos.updateTask(
        this.task.memo,
        this.task.rawText,
        finalRaw,
        body,
        this.state.checked
      );
    } else {
      const memoText = `- [${this.state.checked ? "x" : " "}] ${finalRaw}`;
      const content = body.length
        ? [memoText, ...body.map((line) => `  ${line}`)].join("\n")
        : memoText;
      await this.memos.addMemo(content);
    }
  }

  onClose(): void {
    const shouldSave =
      this.dirty && !this.skipSave && !this.saving && this.state.raw.trim().length > 0;
    document.querySelectorAll(".memoria-dp, .memoria-priority-popover").forEach((el) => el.remove());
    this.contentEl.empty();
    if (!shouldSave) return;
    this.saving = true;
    void this.persist()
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
    window.setTimeout(() => input.focus(), 0);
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
