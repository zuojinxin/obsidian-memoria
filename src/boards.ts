// ================= Memoria+ 看板（纯 Markdown 存储） =================
// 每块看板一个文件：Memoria/Boards/<看板名>.md
//   ---
//   memoria-board: true
//   name: "项目看板"
//   doneColumn: "已完成"
//   ---
//   ## 待办
//   - [ ] 任务 📅 2026-12-08 ⏰ 09:00 🔔 提前1天
//     备注正文
//   - 笔记卡
//   ## 进行中
//   列 = ## 标题；卡片 = 列表项；任务卡沿用现有 📅/⏰/🔔/🔁 语法。

import { App, TFile, TFolder, normalizePath, parseYaml } from "obsidian";
import { Memo } from "./types";
import { ParsedTask, parseTasks } from "./tasks";

export interface BoardCard {
  type: "task" | "note";
  /** 卡片首行正文（不含 - [ ] / - 前缀） */
  raw: string;
  checked: boolean;
  /** 缩进正文（每条一行，不含缩进） */
  body: string[];
  /** 系统看板专用：这条卡片对应的 Memoria 任务 */
  sourceTask?: ParsedTask;
  /** 系统「今天 / 本周 / 收藏」视图：这条卡片对应的 Memoria 笔记 */
  sourceMemo?: Memo;
}

export interface BoardColumn {
  name: string;
  cards: BoardCard[];
}

export interface Board {
  path: string;
  name: string;
  /** 勾选任务后自动移入的列；null = 不自动移动 */
  doneColumn: string | null;
  columns: BoardColumn[];
  /** 默认「Memoria 收件箱」：虚拟看板，卡片直接来自 Memoria 任务 */
  system?: boolean;
}

/** 默认看板（虚拟，不落盘） */
export const INBOX_BOARD_PATH = "__memoria_inbox__";
export const INBOX_BOARD_NAME = "Memoria 收件箱";
export const INBOX_TODO_COLUMN = "待办";
export const INBOX_DONE_COLUMN = "已完成";

export type BoardPriority = "high" | "medium" | "low" | "none";

const PRIORITY_MARKERS: Record<Exclude<BoardPriority, "none">, string> = {
  high: "⏫",
  medium: "🔼",
  low: "🔽",
};

/** 从卡片首行拆出优先级标记，保持文件里仍是纯 Markdown */
export function parseBoardPriority(raw: string): {
  raw: string;
  priority: BoardPriority;
} {
  let text = raw;
  let priority: BoardPriority = "none";
  for (const key of ["high", "medium", "low"] as const) {
    const marker = PRIORITY_MARKERS[key];
    if (!text.includes(marker)) continue;
    if (priority === "none") priority = key;
    text = text.split(marker).join(" ");
  }
  return { raw: text.replace(/[ \t]+/g, " ").trim(), priority };
}

export function withBoardPriority(raw: string, priority: BoardPriority): string {
  const base = parseBoardPriority(raw).raw;
  if (!base || priority === "none") return base;
  return `${base} ${PRIORITY_MARKERS[priority]}`;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const HEADING_RE = /^##\s+(.+?)\s*$/;
const TASK_RE = /^\s*[-*+]\s+\[( |x|X)\]\s+(.*)$/;
const NOTE_RE = /^\s*[-*+]\s+(.*)$/;

function sanitizeFileName(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|#^[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim() || "未命名看板"
  );
}

function uniqueName(base: string, used: Set<string>): string {
  let name = base;
  let i = 2;
  while (used.has(name)) {
    name = `${base} ${i}`;
    i++;
  }
  return name;
}

/** 列名会写进 ## 标题，不能带换行 / 前导 # */
function cleanColumnName(name: string): string {
  return name
    .replace(/\r?\n/g, " ")
    .replace(/^\s*#+\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 解析一个看板文件；不是看板文件返回 null */
export function parseBoard(path: string, content: string): Board | null {
  const fm = content.match(FRONTMATTER_RE);
  let name = path.split("/").pop()?.replace(/\.md$/i, "") ?? "看板";
  let doneColumn: string | null = null;
  let isBoard = false;
  if (fm) {
    try {
      const data = parseYaml(fm[1]) as Record<string, unknown> | null;
      if (data && typeof data === "object") {
        if (data["memoria-board"] === true) isBoard = true;
        if (typeof data.name === "string" && data.name.trim())
          name = data.name.trim();
        if (typeof data.doneColumn === "string" && data.doneColumn.trim())
          doneColumn = data.doneColumn.trim();
      }
    } catch {
      // frontmatter 损坏：仍按普通 Markdown 尝试解析
    }
  }
  if (!isBoard) return null;

  const body = fm ? content.slice(fm[0].length) : content;
  const lines = body.split(/\r?\n/);
  const columns: BoardColumn[] = [];
  let current: BoardColumn | null = null;
  let lastCard: BoardCard | null = null;

  for (const line of lines) {
    const h = line.match(HEADING_RE);
    if (h) {
      current = { name: h[1].trim(), cards: [] };
      columns.push(current);
      lastCard = null;
      continue;
    }
    if (!current) continue;

    // 缩进正文：先于卡片判断，避免备注里的 "- 列表项" 被当成新卡片
    if (lastCard && /^\s{2,}\S/.test(line)) {
      lastCard.body.push(line.replace(/^\s{2}/, "").replace(/\s+$/, ""));
      continue;
    }

    const task = line.match(TASK_RE);
    if (task) {
      lastCard = {
        type: "task",
        raw: task[2],
        checked: task[1].toLowerCase() === "x",
        body: [],
      };
      current.cards.push(lastCard);
      continue;
    }
    const note = line.match(NOTE_RE);
    if (note) {
      lastCard = { type: "note", raw: note[1], checked: false, body: [] };
      current.cards.push(lastCard);
      continue;
    }
    if (!line.trim()) continue;
    // 其它内容忽略（看板文件由 Memoria 管理）
  }

  return { path, name, doneColumn, columns };
}

/** 在列里按内容定位卡片下标。
 *  弹窗打开期间文件可能被外部（OneDrive 同步 / 手动编辑）改动，
 *  继续按下标写回会改错卡片，所以先按内容找，找不到再按下标兜底。 */
export function findCardIndex(col: BoardColumn, card: BoardCard): number {
  const body = card.body.join("\n");
  const exact = col.cards.findIndex(
    (c) =>
      c.type === card.type &&
      c.raw === card.raw &&
      c.checked === card.checked &&
      c.body.join("\n") === body
  );
  if (exact >= 0) return exact;
  return col.cards.findIndex((c) => c.type === card.type && c.raw === card.raw);
}

export function serializeBoard(board: Board): string {
  const fm = [
    "---",
    "memoria-board: true",
    `name: ${JSON.stringify(board.name)}`,
    `doneColumn: ${JSON.stringify(board.doneColumn ?? "")}`,
    "---",
    "",
  ].join("\n");

  const cols = board.columns
    .map((col) => {
      const cards = col.cards.map((card) => {
        const head =
          card.type === "task"
            ? `- [${card.checked ? "x" : " "}] ${card.raw}`
            : `- ${card.raw}`;
        const body = card.body
          .map((line) => `  ${line}`.replace(/\s+$/, ""))
          .join("\n");
        return body ? `${head}\n${body}` : head;
      });
      return `## ${col.name}\n\n${cards.join("\n\n")}`.trimEnd();
    })
    .join("\n\n");

  return `${fm}\n${cols}\n`;
}

export class BoardStore {
  private app: App;
  private folder: string;
  private cache: Board[] = [];
  private listeners = new Set<() => void>();

  constructor(app: App, memoriaFolder: string) {
    this.app = app;
    this.folder = normalizePath(`${memoriaFolder}/Boards`);
    this.cache = [this.inboxBoard()];
  }

  /** 默认看板：卡片由 BoardView 从 Memoria 任务实时生成 */
  inboxBoard(): Board {
    return {
      path: INBOX_BOARD_PATH,
      name: INBOX_BOARD_NAME,
      doneColumn: INBOX_DONE_COLUMN,
      system: true,
      columns: [
        { name: INBOX_TODO_COLUMN, cards: [] },
        { name: INBOX_DONE_COLUMN, cards: [] },
      ],
    };
  }

  getFolder(): string {
    return this.folder;
  }

  isBoardPath(path: string): boolean {
    if (path === INBOX_BOARD_PATH) return false;
    return normalizePath(path).startsWith(`${this.folder}/`);
  }

  isSystemPath(path: string): boolean {
    return path === INBOX_BOARD_PATH;
  }

  getCached(): Board[] {
    return this.cache;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }

  async refresh(): Promise<void> {
    const folder = this.app.vault.getAbstractFileByPath(this.folder);
    const boards: Board[] = [];
    if (folder instanceof TFolder) {
      const files = folder.children.filter(
        (f): f is TFile => f instanceof TFile && f.extension === "md"
      );
      for (const file of files) {
        try {
          const content = await this.app.vault.read(file);
          const board = parseBoard(file.path, content);
          if (board) boards.push(board);
        } catch {
          // 单个文件读失败不影响其它看板
        }
      }
    }
    boards.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    this.cache = [this.inboxBoard(), ...boards];
    this.emit();
  }

  async ensureFolder(): Promise<void> {
    const parts = this.folder.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        await this.app.vault.createFolder(cur);
      }
    }
  }

  async getBoard(path: string): Promise<Board | null> {
    if (path === INBOX_BOARD_PATH) return this.inboxBoard();
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return null;
    return parseBoard(path, await this.app.vault.read(file));
  }

  private async write(board: Board): Promise<void> {
    if (board.system) {
      throw new Error("默认看板是 Memoria 任务的镜像，请直接改任务");
    }
    const file = this.app.vault.getAbstractFileByPath(board.path);
    if (!(file instanceof TFile)) throw new Error("看板文件不存在");
    await this.app.vault.modify(file, serializeBoard(board));
    await this.refresh();
  }

  async createBoard(
    name: string,
    columnNames: string[],
    doneColumn?: string | null
  ): Promise<Board> {
    await this.ensureFolder();
    const clean = sanitizeFileName(name);
    const used = new Set(this.cache.map((b) => b.name));
    const finalName = uniqueName(clean, used);
    const path = normalizePath(`${this.folder}/${finalName}.md`);
    if (this.app.vault.getAbstractFileByPath(path)) {
      throw new Error("同名看板已存在");
    }
    const cols = (columnNames.length ? columnNames : ["待办", "进行中", "已完成"])
      .map((n) => cleanColumnName(n))
      .filter(Boolean);
    const board: Board = {
      path,
      name: finalName,
      doneColumn: doneColumn ? cleanColumnName(doneColumn) : cols[cols.length - 1] ?? null,
      columns: cols.map((n) => ({ name: n, cards: [] })),
    };
    await this.app.vault.create(path, serializeBoard(board));
    await this.refresh();
    return board;
  }

  async deleteBoard(path: string): Promise<void> {
    if (path === INBOX_BOARD_PATH) throw new Error("默认看板不能删除");
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.app.vault.delete(file);
    await this.refresh();
  }

  async renameBoard(path: string, name: string): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    board.name = name.trim() || board.name;
    await this.write(board);
  }

  async setDoneColumn(path: string, column: string | null): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    board.doneColumn = column;
    await this.write(board);
  }

  async addColumn(path: string, name: string): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const clean = cleanColumnName(name);
    if (!clean) return;
    if (board.columns.some((c) => c.name === clean)) {
      throw new Error("列名已存在");
    }
    board.columns.push({ name: clean, cards: [] });
    await this.write(board);
  }

  async renameColumn(path: string, oldName: string, newName: string): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const clean = cleanColumnName(newName);
    if (!clean) return;
    const col = board.columns.find((c) => c.name === oldName);
    if (!col) throw new Error("列不存在");
    if (clean !== oldName && board.columns.some((c) => c.name === clean)) {
      throw new Error("列名已存在");
    }
    col.name = clean;
    if (board.doneColumn === oldName) board.doneColumn = clean;
    await this.write(board);
  }

  async deleteColumn(path: string, name: string): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    if (board.columns.length <= 1) throw new Error("至少保留一列");
    const idx = board.columns.findIndex((c) => c.name === name);
    if (idx < 0) return;
    const [removed] = board.columns.splice(idx, 1);
    const target = board.columns[Math.min(idx, board.columns.length - 1)];
    target.cards.push(...removed.cards);
    if (board.doneColumn === name) board.doneColumn = null;
    await this.write(board);
  }

  async moveColumn(path: string, name: string, delta: number): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const idx = board.columns.findIndex((c) => c.name === name);
    const next = idx + delta;
    if (idx < 0 || next < 0 || next >= board.columns.length) return;
    const [col] = board.columns.splice(idx, 1);
    board.columns.splice(next, 0, col);
    await this.write(board);
  }

  async addCard(
    path: string,
    columnName: string,
    type: "task" | "note",
    raw: string,
    body: string[] = []
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) throw new Error("列不存在");
    col.cards.push({
      type,
      raw: raw.trim(),
      checked: false,
      body: body.filter((l) => l.trim().length > 0),
    });
    await this.write(board);
  }

  async updateCard(
    path: string,
    columnName: string,
    index: number,
    patch: Partial<BoardCard>
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col || !col.cards[index]) throw new Error("卡片不存在");
    col.cards[index] = { ...col.cards[index], ...patch };
    await this.write(board);
  }

  /** 按卡片内容定位后更新（弹窗打开期间文件可能被外部改动） */
  async updateCardByRef(
    path: string,
    columnName: string,
    ref: BoardCard,
    patch: Partial<BoardCard>
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) throw new Error("列不存在");
    const index = findCardIndex(col, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    col.cards[index] = { ...col.cards[index], ...patch };
    await this.write(board);
  }

  /** 一次写回：改内容 + 按需勾选搬运。
   *  弹窗保存时勾选状态和文本可能一起变，分两次写会「先改内容、再按旧内容找卡片」找不到，
   *  所以在同一份 board 上一次做完。 */
  async saveCardByRef(
    path: string,
    columnName: string,
    ref: BoardCard,
    patch: Partial<BoardCard>,
    options?: { applyChecked?: boolean }
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) throw new Error("列不存在");
    const index = findCardIndex(col, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    col.cards[index] = { ...col.cards[index], ...patch };
    if (options?.applyChecked) {
      this.applyChecked(board, col, index, !!col.cards[index].checked);
    }
    await this.write(board);
  }

  async deleteCard(path: string, columnName: string, index: number): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) return;
    col.cards.splice(index, 1);
    await this.write(board);
  }

  /** 按卡片内容定位后删除 */
  async deleteCardByRef(
    path: string,
    columnName: string,
    ref: BoardCard
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) return;
    const index = findCardIndex(col, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    col.cards.splice(index, 1);
    await this.write(board);
  }

  /** 按卡片内容定位后勾选 / 取消勾选（含完成列搬运） */
  async setCardCheckedByRef(
    path: string,
    columnName: string,
    ref: BoardCard,
    checked: boolean
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) throw new Error("列不存在");
    const index = findCardIndex(col, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    this.applyChecked(board, col, index, checked);
    await this.write(board);
  }

  async moveCard(
    path: string,
    fromColumn: string,
    fromIndex: number,
    toColumn: string,
    toIndex: number
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const from = board.columns.find((c) => c.name === fromColumn);
    const to = board.columns.find((c) => c.name === toColumn);
    if (!from || !to || !from.cards[fromIndex]) return;
    const [card] = from.cards.splice(fromIndex, 1);
    const insertAt = Math.max(0, Math.min(toIndex, to.cards.length));
    to.cards.splice(insertAt, 0, card);
    await this.write(board);
  }

  /** 勾选任务：若看板设置了完成列，勾上时自动把卡片移到完成列末尾 */
  async setCardChecked(
    path: string,
    rawText: string,
    checked: boolean
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    let foundCol: BoardColumn | null = null;
    let foundIdx = -1;
    for (const col of board.columns) {
      const idx = col.cards.findIndex(
        (c) => c.type === "task" && (c.raw === rawText || c.raw.trim() === rawText.trim())
      );
      if (idx >= 0) {
        foundCol = col;
        foundIdx = idx;
        break;
      }
    }
    if (!foundCol || foundIdx < 0) throw new Error("卡片不存在");
    this.applyChecked(board, foundCol, foundIdx, checked);
    await this.write(board);
  }

  /** 勾选状态变更 + 完成列搬运（列内下标版） */
  private applyChecked(
    board: Board,
    col: BoardColumn,
    index: number,
    checked: boolean
  ): void {
    const card = col.cards[index];
    if (!card) return;
    card.checked = checked;

    if (checked && board.doneColumn && col.name !== board.doneColumn) {
      const done = board.columns.find((c) => c.name === board.doneColumn);
      if (done) {
        col.cards.splice(index, 1);
        done.cards.push(card);
      }
    } else if (!checked && board.doneColumn && col.name === board.doneColumn) {
      // 取消勾选：从完成列挪回第一块非完成列，别让未完成任务留在「已完成」
      const back = board.columns.find((c) => c.name !== board.doneColumn);
      if (back) {
        col.cards.splice(index, 1);
        back.cards.unshift(card);
      }
    }
  }

  /** 把看板里的任务卡转成 ParsedTask（复用现有解析 / 分桶 / 提醒） */
  boardTasks(board: Board): ParsedTask[] {
    const out: ParsedTask[] = [];
    for (const col of board.columns) {
      for (const card of col.cards) {
        if (card.type !== "task") continue;
        const memo: Memo = {
          file: board.path,
          date: board.name,
          time: "",
          datetime: new Date(0),
          content: `- [${card.checked ? "x" : " "}] ${card.raw}`,
          tags: [],
          hasImage: false,
          hasLink: false,
          isPinned: false,
          isStarred: false,
          hasOpenTask: !card.checked,
          hasClosedTask: card.checked,
          range: [0, 0],
        };
        const parsed = parseTasks(memo)[0];
        if (parsed) out.push(parsed);
      }
    }
    return out;
  }

  allTasks(): ParsedTask[] {
    // 默认收件箱是 Memoria 任务的镜像，任务已由 MemoStore 提供，避免重复
    return this.cache
      .filter((board) => !board.system)
      .flatMap((board) => this.boardTasks(board));
  }
}
