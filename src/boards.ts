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
import { fmtDate, fmtTime } from "./parser";

export interface BoardCard {
  type: "task" | "note";
  /** 卡片首行正文（不含 - [ ] / - 前缀） */
  raw: string;
  checked: boolean;
  /** 缩进正文（每条一行，不含缩进） */
  body: string[];
  /** 卡片创建时间（ISO）；旧文件没有这个字段时回退到看板文件时间 */
  created?: string;
  /** 卡片级到期日（yyyy-MM-dd）；一张卡片只有一个时间，卡内任务共享 */
  due?: string | null;
  /** 卡片级到期时间（HH:mm） */
  dueTime?: string | null;
  /** 卡片级提醒：准时 / 提前1天 等 */
  reminder?: string | null;
  /** 卡片级重复规则 */
  repeat?: string | null;
  /** 系统看板专用：这条卡片对应的 Memoria 任务 */
  sourceTask?: ParsedTask;
  /** 系统「今天 / 本周 / 收藏」视图：这条卡片对应的 Memoria 笔记 */
  sourceMemo?: Memo;
  /** 系统收件箱完成记录：近似完成时间（毫秒），用于完成卡片排序 */
  completedAt?: number;
}

export interface BoardColumn {
  name: string;
  cards: BoardCard[];
}

/** 一张有卡片级时间的卡片；提醒按卡片去重，不按卡内任务重复 */
export interface BoardCardDue {
  board: Board;
  column: BoardColumn;
  card: BoardCard;
  due: string;
  dueTime: string | null;
  reminder: string | null;
  repeat: string | null;
  summary: string;
  done: boolean;
  /** 提醒去重 key：同一张卡、同一个时间只提醒一次 */
  key: string;
}

export interface Board {
  path: string;
  name: string;
  /** 勾选任务后自动移入的列；null = 不自动移动 */
  doneColumn: string | null;
  columns: BoardColumn[];
  /** 归档卡片；不参与看板列渲染，但仍进入全部笔记 / 历史 */
  archive?: BoardCard[];
  /** 默认「Memoria 收件箱」：虚拟看板，卡片直接来自 Memoria 任务 */
  system?: boolean;
}

/** 看板文件末尾的隐藏归档区；沿用 Kanban 插件的 `***` + `## Archive` 约定。 */
const ARCHIVE_HEADING = "Archive";

/** 默认看板（虚拟，不落盘） */
export const INBOX_BOARD_PATH = "__memoria_inbox__";
export const INBOX_BOARD_NAME = "Memoria 收件箱";
export const INBOX_TODO_COLUMN = "待办";
export const INBOX_DONE_COLUMN = "已完成";

export type BoardPriority = "high" | "medium" | "low" | "none";

/** 去掉正文首尾空行，但保留中间空行（Markdown 段落、代码块需要）。 */
function trimBodyLines(body: string[]): string[] {
  const lines = body.map((line) => line.replace(/\s+$/, ""));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

const PRIORITY_MARKERS: Record<Exclude<BoardPriority, "none">, string> = {
  high: "⏫",
  medium: "🔼",
  low: "🔽",
};

/** 卡片正文里的 Markdown 任务行：- [ ] / - [x]，也兼容 1. [ ] */
const CARD_TASK_LINE_RE = /^\s*(?:[-*+]|\d+\.)\s+\[([ xX])\](?:\s+|$)/;

/** 正文任务行去掉缩进和复选框前缀后的文本 */
function cardTaskText(line: string): string | null {
  if (!CARD_TASK_LINE_RE.test(line)) return null;
  return line.replace(/^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s*/, "").trim();
}

function cardTaskStates(body: string[]): boolean[] {
  const states: boolean[] = [];
  for (const line of body) {
    const match = line.match(CARD_TASK_LINE_RE);
    if (match) states.push(match[1].toLowerCase() === "x");
  }
  return states;
}

/** 卡片是否算完成：任务卡本身勾选 + 正文任务全部勾选；没有任务时只有任务卡本身可完成。 */
export function cardIsComplete(card: BoardCard): boolean {
  const bodyStates = cardTaskStates(card.body);
  const hasTasks = card.type === "task" || bodyStates.length > 0;
  if (!hasTasks) return false;
  return (
    (card.type !== "task" || card.checked) && bodyStates.every(Boolean)
  );
}

/** 卡片时间提醒/卡片列表用的简短摘要 */
function cardSummary(card: BoardCard): string {
  const lines = [card.raw, ...card.body];
  for (const line of lines) {
    const text = line
      .replace(/^\s*(?:[-*+]|\d+\.)\s+\[[ xX]\]\s*/, "")
      .replace(/[#*_`>~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    // 无标题卡片的 raw 可能只有优先级标记，摘要应落到正文任务上。
    if (/^[🔺⏫🔼🔽⏬\s]+$/.test(text)) continue;
    if (text) return text.length > 48 ? `${text.slice(0, 48)}…` : text;
  }
  return "看板卡片";
}

/** 显式设置优先；没设置时兼容常见的完成列命名。 */
export function getDoneColumnName(board: Board): string | null {
  if (board.doneColumn) return board.doneColumn;
  return (
    board.columns.find((col) => /^(已完成|完成|done|completed)$/i.test(col.name.trim()))
      ?.name ?? null
  );
}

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
  if (priority === "none") return base;
  // 无标题的任务列表卡：没有正文首行，但优先级仍要保留在卡片上，
  // 用单独的优先级标记作为 raw，renderCard 会把它解析成旗标。
  if (!base) return PRIORITY_MARKERS[priority];
  return `${base} ${PRIORITY_MARKERS[priority]}`;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const HEADING_RE = /^##\s+(.+?)\s*$/;
const TASK_RE = /^\s*[-*+]\s+\[( |x|X)\]\s+(.*)$/;
const NOTE_RE = /^\s*[-*+]\s+(.*)$/;
/** 卡片创建时间以隐藏 HTML 注释保存在首行末尾，不进入卡片正文 */
const CREATED_RE = /\s*<!--\s*memoria-created:(.*?)\s*-->\s*$/;
/** 卡片级时间以隐藏 HTML 注释保存在首行末尾；正文里不再出现 📅 token */
const CARD_DUE_RE = /\s*<!--\s*memoria-card-due:(.*?)\s*-->\s*$/;

interface CardMetaParts {
  raw: string;
  created?: string;
  due?: string | null;
  dueTime?: string | null;
  reminder?: string | null;
  repeat?: string | null;
}

function parseCardDueMeta(value: string): {
  due: string | null;
  dueTime: string | null;
  reminder: string | null;
  repeat: string | null;
} {
  try {
    const data = JSON.parse(value) as Record<string, unknown>;
    const due =
      typeof data.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.due)
        ? data.due
        : null;
    const dueTime =
      typeof data.time === "string" && /^\d{1,2}:\d{2}$/.test(data.time)
        ? data.time.padStart(5, "0")
        : null;
    const reminder =
      typeof data.reminder === "string" && data.reminder.trim()
        ? data.reminder.trim()
        : null;
    const repeat =
      typeof data.repeat === "string" && data.repeat.trim()
        ? data.repeat.trim()
        : null;
    return { due, dueTime, reminder, repeat };
  } catch {
    return { due: null, dueTime: null, reminder: null, repeat: null };
  }
}

function splitCardMeta(raw: string): CardMetaParts {
  let text = raw.trim();
  let created: string | undefined;
  let due: string | null = null;
  let dueTime: string | null = null;
  let reminder: string | null = null;
  let repeat: string | null = null;

  // 注释顺序是 created 在前、due 在后；从末尾循环剥离，兼容旧文件和新文件。
  for (let guard = 0; guard < 3; guard++) {
    const dueMatch = text.match(CARD_DUE_RE);
    if (dueMatch) {
      const parsed = parseCardDueMeta(dueMatch[1]);
      due = parsed.due;
      dueTime = parsed.dueTime;
      reminder = parsed.reminder;
      repeat = parsed.repeat;
      text = text.slice(0, dueMatch.index).trim();
      continue;
    }
    const createdMatch = text.match(CREATED_RE);
    if (createdMatch) {
      created = createdMatch[1].trim() || undefined;
      text = text.slice(0, createdMatch.index).trim();
      continue;
    }
    break;
  }

  return { raw: text, created, due, dueTime, reminder, repeat };
}

function serializeCardDue(card: BoardCard): string {
  if (!card.due) return "";
  const payload = {
    due: card.due,
    time: card.dueTime ?? null,
    reminder: card.reminder ?? null,
    repeat: card.repeat ?? null,
  };
  return ` <!-- memoria-card-due:${JSON.stringify(payload)} -->`;
}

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
  let archiveColumn: BoardColumn | null = null;
  let current: BoardColumn | null = null;
  let lastCard: BoardCard | null = null;
  let previousNonEmpty = "";

  for (const line of lines) {
    const h = line.match(HEADING_RE);
    if (h) {
      const name = h[1].trim();
      const isArchive =
        name === ARCHIVE_HEADING && previousNonEmpty.trim() === "***";
      current = { name, cards: [] };
      if (isArchive) archiveColumn = current;
      else columns.push(current);
      lastCard = null;
      previousNonEmpty = line.trim();
      continue;
    }
    if (line.trim()) previousNonEmpty = line.trim();
    if (!current) continue;

    // 缩进正文：先于卡片判断，避免备注里的 "- 列表项" 被当成新卡片。
    // 两空格空行也要保留，否则 Markdown 段落/代码块会被压扁。
    if (lastCard && /^\s{2,}/.test(line)) {
      lastCard.body.push(line.replace(/^\s{2}/, "").replace(/\s+$/, ""));
      continue;
    }

    const task = line.match(TASK_RE);
    if (task) {
      const meta = splitCardMeta(task[2]);
      lastCard = {
        type: "task",
        raw: meta.raw,
        checked: task[1].toLowerCase() === "x",
        body: [],
        created: meta.created,
        due: meta.due ?? null,
        dueTime: meta.dueTime ?? null,
        reminder: meta.reminder ?? null,
        repeat: meta.repeat ?? null,
      };
      current.cards.push(lastCard);
      continue;
    }
    const note = line.match(NOTE_RE);
    if (note) {
      const meta = splitCardMeta(note[1]);
      lastCard = {
        type: "note",
        raw: meta.raw,
        checked: false,
        body: [],
        created: meta.created,
        due: meta.due ?? null,
        dueTime: meta.dueTime ?? null,
        reminder: meta.reminder ?? null,
        repeat: meta.repeat ?? null,
      };
      current.cards.push(lastCard);
      continue;
    }
    if (!line.trim()) continue;
    // 其它内容忽略（看板文件由 Memoria 管理）
  }

  return {
    path,
    name,
    doneColumn,
    columns,
    archive: archiveColumn?.cards ?? [],
  };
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
      c.body.join("\n") === body &&
      (c.due ?? null) === (card.due ?? null) &&
      (c.dueTime ?? null) === (card.dueTime ?? null)
  );
  if (exact >= 0) return exact;
  return col.cards.findIndex((c) => c.type === card.type && c.raw === card.raw);
}

/** 归档区在 UI 里显示为「归档」，文件标题是 Archive。 */
export function isArchiveColumn(name: string): boolean {
  return name === "归档" || name === "Archive";
}

function serializeCard(card: BoardCard): string {
  const created = card.created
    ? ` <!-- memoria-created:${card.created} -->`
    : "";
  const dueMeta = serializeCardDue(card);
  const head =
    card.type === "task"
      ? `- [${card.checked ? "x" : " "}] ${card.raw}${created}${dueMeta}`
      : `- ${card.raw}${created}${dueMeta}`;
  const body = card.body
    .map((line) =>
      line.trim()
        ? `  ${line}`.replace(/\s+$/, "")
        : "  "
    )
    .join("\n");
  return body ? `${head}\n${body}` : head;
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
      const cards = col.cards.map(serializeCard);
      return `## ${col.name}\n\n${cards.join("\n\n")}`.trimEnd();
    })
    .join("\n\n");

  const archive = board.archive?.length
    ? `***\n\n## ${ARCHIVE_HEADING}\n\n${board.archive
        .map(serializeCard)
        .join("\n\n")}`
    : "";

  return `${fm}\n${cols}${archive ? `\n\n${archive}` : ""}\n`;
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
    // 旧看板卡片没有 created 字段：在第一次写回时用旧文件的 mtime 补一次，
    // 之后卡片创建时间就会稳定保存，不会因为后续编辑看板而漂移。
    const fallbackCreated = new Date(file.stat.mtime).toISOString();
    for (const col of board.columns) {
      for (const card of col.cards) {
        if (!card.created) card.created = fallbackCreated;
      }
    }
    for (const card of board.archive ?? []) {
      if (!card.created) card.created = fallbackCreated;
    }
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

  /** 拖拽列头后按目标下标重排；target 为移除当前列后的插入下标 */
  async reorderColumn(path: string, name: string, target: number): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const idx = board.columns.findIndex((c) => c.name === name);
    if (idx < 0) return;
    const [col] = board.columns.splice(idx, 1);
    const insertAt = Math.max(0, Math.min(target, board.columns.length));
    board.columns.splice(insertAt, 0, col);
    await this.write(board);
  }

  async addCard(
    path: string,
    columnName: string,
    type: "task" | "note",
    raw: string,
    body: string[] = [],
    meta: Partial<
      Pick<BoardCard, "due" | "dueTime" | "reminder" | "repeat">
    > = {}
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) throw new Error("列不存在");
    col.cards.push({
      type,
      raw: raw.trim(),
      checked: false,
      body: trimBodyLines(body),
      created: new Date().toISOString(),
      due: meta.due ?? null,
      dueTime: meta.dueTime ?? null,
      reminder: meta.reminder ?? null,
      repeat: meta.repeat ?? null,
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
    const archive = isArchiveColumn(columnName);
    const cards = archive
      ? (board.archive ??= [])
      : board.columns.find((c) => c.name === columnName)?.cards;
    if (!cards) throw new Error("列不存在");
    const index = findCardIndex({ name: columnName, cards }, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    cards[index] = { ...cards[index], ...patch };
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
    options?: { applyChecked?: boolean; autoChecklist?: boolean }
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const archive = isArchiveColumn(columnName);
    const cards = archive
      ? (board.archive ??= [])
      : board.columns.find((c) => c.name === columnName)?.cards;
    if (!cards) throw new Error("列不存在");
    const index = findCardIndex({ name: columnName, cards }, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    cards[index] = { ...cards[index], ...patch };
    if (!archive) {
      const col = { name: columnName, cards };
      if (options?.applyChecked) {
        this.applyChecked(board, col, index, !!cards[index].checked);
      } else if (options?.autoChecklist) {
        this.applyChecklistCompletion(board, col, index);
      }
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
    const archive = isArchiveColumn(columnName);
    const cards = archive
      ? (board.archive ??= [])
      : board.columns.find((c) => c.name === columnName)?.cards;
    if (!cards) return;
    const index = findCardIndex({ name: columnName, cards }, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    cards.splice(index, 1);
    await this.write(board);
  }

  /** 按卡片内容定位后移入归档区；只写入看板文件，不删除源内容。 */
  async archiveCardByRef(
    path: string,
    columnName: string,
    ref: BoardCard
  ): Promise<void> {
    if (isArchiveColumn(columnName)) return;
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col) throw new Error("列不存在");
    const index = findCardIndex(col, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    const [card] = col.cards.splice(index, 1);
    if (card) {
      board.archive = [...(board.archive ?? []), card];
      await this.write(board);
    }
  }

  /** 按卡片内容定位后从归档区永久删除 */
  async deleteArchiveCardByRef(path: string, ref: BoardCard): Promise<void> {
    await this.deleteCardByRef(path, "归档", ref);
  }

  /** 完成列的批量归档：整列卡片移入归档区。 */
  async archiveColumnCards(path: string, columnName: string): Promise<number> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col || !col.cards.length) return 0;
    const cards = col.cards.splice(0, col.cards.length);
    board.archive = [...(board.archive ?? []), ...cards];
    await this.write(board);
    return cards.length;
  }

  /** 完成列的批量删除：整列卡片从看板文件永久删除。 */
  async deleteColumnCards(path: string, columnName: string): Promise<number> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const col = board.columns.find((c) => c.name === columnName);
    if (!col || !col.cards.length) return 0;
    const count = col.cards.length;
    col.cards.splice(0, count);
    await this.write(board);
    return count;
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

  /** 按卡片内容定位后移到另一列（编辑器里切换所属列）。 */
  async moveCardByRef(
    path: string,
    fromColumn: string,
    ref: BoardCard,
    toColumn: string
  ): Promise<void> {
    if (fromColumn === toColumn) return;
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const from = board.columns.find((c) => c.name === fromColumn);
    const to = board.columns.find((c) => c.name === toColumn);
    if (!from || !to) throw new Error("列不存在");
    const index = findCardIndex(from, ref);
    if (index < 0) throw new Error("卡片已被改动，请重新打开");
    const [card] = from.cards.splice(index, 1);
    if (card) to.cards.push(card);
    await this.write(board);
  }

  /** 勾选任务：支持任务卡首行，也支持笔记卡正文里的任务行。
   *  勾上时如果卡片里的任务全部完成，自动把整张卡片移到完成列。 */
  async setCardChecked(
    path: string,
    rawText: string,
    checked: boolean
  ): Promise<void> {
    const board = await this.getBoard(path);
    if (!board) throw new Error("看板文件不存在");
    const wanted = rawText.trim();
    let foundCol: BoardColumn | null = null;
    let foundIdx = -1;
    let foundBodyIdx = -1;
    let foundArchiveCard: BoardCard | null = null;
    let foundArchiveBodyIdx = -1;

    const matchCard = (card: BoardCard, idx: number): boolean => {
      // 任务卡首行优先匹配，保持原有行为。
      if (
        card.type === "task" &&
        (card.raw === rawText || card.raw.trim() === wanted)
      ) {
        foundIdx = idx;
        foundBodyIdx = -1;
        return true;
      }
      const bodyIdx = card.body.findIndex(
        (line) => cardTaskText(line) === wanted
      );
      if (bodyIdx >= 0) {
        foundIdx = idx;
        foundBodyIdx = bodyIdx;
        return true;
      }
      return false;
    };

    for (const col of board.columns) {
      for (let idx = 0; idx < col.cards.length; idx++) {
        if (matchCard(col.cards[idx], idx)) {
          foundCol = col;
          break;
        }
      }
      if (foundCol) break;
    }

    if (!foundCol) {
      for (let idx = 0; idx < (board.archive ?? []).length; idx++) {
        const card = board.archive![idx];
        if (matchCard(card, idx)) {
          foundArchiveCard = card;
          foundArchiveBodyIdx = foundBodyIdx;
          break;
        }
      }
    }

    if ((!foundCol || foundIdx < 0) && !foundArchiveCard) {
      throw new Error("卡片不存在");
    }

    // 归档卡只改卡片本身，不再触发完成列搬运；取消勾选后仍留在归档区。
    if (foundArchiveCard) {
      if (foundArchiveBodyIdx >= 0) {
        const body = [...foundArchiveCard.body];
        body[foundArchiveBodyIdx] = body[foundArchiveBodyIdx].replace(
          /^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\])/,
          `$1${checked ? "x" : " "}$3`
        );
        foundArchiveCard.body = body;
      } else {
        foundArchiveCard.checked = checked;
      }
      await this.write(board);
      return;
    }

    const card = foundCol!.cards[foundIdx];
    if (foundBodyIdx >= 0) {
      // 任务在正文里：只改这一行，再按整张卡片的清单完成度决定是否搬运。
      const body = [...card.body];
      body[foundBodyIdx] = body[foundBodyIdx].replace(
        /^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\])/,
        `$1${checked ? "x" : " "}$3`
      );
      card.body = body;
      this.applyChecklistCompletion(board, foundCol!, foundIdx);
    } else {
      this.applyChecked(board, foundCol!, foundIdx, checked);
    }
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
    this.applyCompletion(board, col, index);
  }

  /** 卡片正文里的任务全部完成时，自动移到完成列；有未完成任务时从完成列移回。 */
  private applyChecklistCompletion(
    board: Board,
    col: BoardColumn,
    index: number
  ): void {
    const card = col.cards[index];
    if (!card) return;
    const bodyStates = cardTaskStates(card.body);
    const hasTasks = card.type === "task" || bodyStates.length > 0;
    const allDone =
      hasTasks &&
      (card.type !== "task" || card.checked) &&
      bodyStates.every(Boolean);
    this.applyCompletion(board, col, index, allDone);
  }

  private applyCompletion(
    board: Board,
    col: BoardColumn,
    index: number,
    allDone?: boolean
  ): void {
    const card = col.cards[index];
    if (!card) return;
    const doneColumn = getDoneColumnName(board);
    if (!doneColumn) return;
    let complete = allDone;
    if (complete === undefined) {
      const bodyStates = cardTaskStates(card.body);
      const hasTasks = card.type === "task" || bodyStates.length > 0;
      complete =
        hasTasks &&
        (card.type !== "task" || card.checked) &&
        bodyStates.every(Boolean);
    }

    const done = board.columns.find((c) => c.name === doneColumn);
    if (!done) return;

    if (complete && col.name !== done.name) {
      col.cards.splice(index, 1);
      done.cards.push(card);
    } else if (!complete && col.name === done.name) {
      // 取消完成或任务被清空：从完成列挪回第一块非完成列
      const back = board.columns.find((c) => c.name !== done.name);
      if (back) {
        col.cards.splice(index, 1);
        back.cards.unshift(card);
      }
    }
  }

  /** 把看板里的任务转成 ParsedTask（复用现有解析 / 分桶 / 提醒）。
   *  任务卡首行和笔记卡正文里的任务行都算；这样主页「待办」也能解析到看板任务。 */
  boardTasks(board: Board): ParsedTask[] {
    const out: ParsedTask[] = [];
    for (const col of board.columns) {
      for (const card of col.cards) {
        const createdDate = card.created ? new Date(card.created) : null;
        const created =
          createdDate && !Number.isNaN(createdDate.getTime())
            ? createdDate
            : null;
        const bodyText = card.body.length
          ? "\n" + card.body.map((line) => `  ${line}`).join("\n")
          : "";
        // 无标题卡片 raw 只有优先级标记时，不能把它当成 Markdown 列表项/标题。
        const visibleRaw =
          card.type === "note" ? parseBoardPriority(card.raw).raw : card.raw;
        const content =
          card.type === "task"
            ? `- [${card.checked ? "x" : " "}] ${visibleRaw}${bodyText}`
            : `${visibleRaw ? `- ${visibleRaw}` : ""}${bodyText}`.trim();
        const memo: Memo = {
          file: board.path,
          // 主页任务卡需要显示卡片创建时间；boardCard 元数据保留看板名，
          // 这样来源仍显示「看板 · 看板名」，不会被日期替换。
          date: created ? fmtDate(created) : board.name,
          time: created ? fmtTime(created) : "",
          datetime: created ?? new Date(0),
          content,
          tags: [],
          hasImage: false,
          hasLink: false,
          isPinned: false,
          isStarred: false,
          hasOpenTask: false,
          hasClosedTask: false,
          range: [0, 0],
          boardCard: {
            boardPath: board.path,
            boardName: board.name,
            column: col.name,
            type: card.type,
            raw: card.raw,
            checked: card.checked,
            body: [...card.body],
            created: card.created,
            due: card.due ?? null,
            dueTime: card.dueTime ?? null,
            reminder: card.reminder ?? null,
            repeat: card.repeat ?? null,
          },
        };
        const parsedTasks = parseTasks(memo);
        memo.hasOpenTask = parsedTasks.some((task) => !task.checked);
        memo.hasClosedTask = parsedTasks.some((task) => task.checked);

        // 看板任务卡按到期日归档，完成/未完成都在全部笔记中保留；
        // 没有到期日的任务与看板笔记一样按看板创建日期归档。
        const firstTask = parsedTasks[0];
        if (card.type === "task" && firstTask?.due) {
          memo.date = firstTask.due;
          memo.time = firstTask.dueTime || "00:00";
          memo.datetime = new Date(`${memo.date}T${memo.time}:00`);
        }
        out.push(...parsedTasks);
      }
    }
    return out;
  }

  /** 卡片级提醒：一张卡只产生一条提醒，卡内任务共享同一个时间。 */
  cardDueItems(): BoardCardDue[] {
    const out: BoardCardDue[] = [];
    for (const board of this.cache) {
      if (board.system) continue;
      for (const column of board.columns) {
        for (const card of column.cards) {
          if (!card.due) continue;
          const reminder =
            card.reminder ?? (card.dueTime ? "准时" : null);
          out.push({
            board,
            column,
            card,
            due: card.due,
            dueTime: card.dueTime ?? null,
            reminder,
            repeat: card.repeat ?? null,
            summary: cardSummary(card),
            done: cardIsComplete(card),
            key: `${board.path}|${card.created ?? card.raw}|${card.due}|${
              card.dueTime ?? ""
            }`,
          });
        }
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
