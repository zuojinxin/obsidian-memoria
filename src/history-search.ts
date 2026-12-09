import { Memo, RESERVED_TAGS } from "./types";
import { ParsedTask, parseTasks } from "./tasks";
import { detectImage, detectLink, extractTags } from "./parser";
import { matchesQuery, parseSearchQuery } from "./search";

export type HistoryTab = "all" | "record" | "task";
export type HistoryDateField = "created" | "due";
export type HistoryStatus = "open" | "done";
export type HistoryAttribute = "with-image" | "with-link";

/** 标签筛选里的特殊值：代表“无标签”，和普通标签互斥。 */
export const UNTAGGED_FILTER = "__untagged__";

/** 来源筛选：__memo__ = 收件箱 / 普通笔记；其余为看板路径 */
export const MEMO_SOURCE = "__memo__";

export interface HistoryDateRange {
  from: string;
  to: string;
}

export interface HistoryQuery {
  keyword: string;
  tags: string[];
  untagged: boolean;
  sources: string[];
  dateRanges: HistoryDateRange[];
  dateField: HistoryDateField;
  statuses: HistoryStatus[];
  attributes: HistoryAttribute[];
}

export interface HistoryRecordItem {
  memo: Memo;
  created: string;
  date: string;
}

export interface HistoryTaskItem {
  task: ParsedTask;
  created: string;
  date: string;
}

/** 本地日期 yyyy-MM-dd（不要用 toISOString，避免 UTC 跨天） */
export function historyDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 卡片的真实创建日期：看板卡优先用 card.created，普通 memo 用 memo.date */
export function historyMemoCreated(memo: Memo): string {
  const raw = memo.boardCard?.created;
  if (raw) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return historyDate(d);
  }
  return /^\d{4}-\d{2}-\d{2}$/.test(memo.date) ? memo.date : "";
}

/** 记录的有效日期：记录视图默认创建时间；任务卡也可按卡片到期日 */
export function historyMemoDate(memo: Memo, field: HistoryDateField): string {
  if (field === "due") return memo.boardCard?.due ?? "";
  return historyMemoCreated(memo);
}

export function historyTaskDate(task: ParsedTask, field: HistoryDateField): string {
  if (field === "due") return task.due || task.memo.boardCard?.due || "";
  return historyMemoCreated(task.memo);
}

function sourceMatches(memo: Memo, sources: string[]): boolean {
  if (!sources.length) return true;
  return sources.some((source) => {
    if (source === MEMO_SOURCE) return !memo.boardCard;
    return memo.boardCard?.boardPath === source;
  });
}

function tagMatches(tags: string[], selected: string[]): boolean {
  if (!selected.length) return true;
  return selected.some((tag) =>
    tags.some((t) => t === tag || t.startsWith(tag + "/"))
  );
}

function dateMatches(date: string, ranges: HistoryDateRange[]): boolean {
  if (!ranges.length) return true;
  if (!date) return false;
  return ranges.some(
    ({ from, to }) =>
      (!from || date >= from) && (!to || date <= to)
  );
}

function memoSearchable(memo: Memo): string {
  if (!memo.boardCard) return memo.content;
  return `${memo.content}\n${memo.boardCard.boardName}\n${memo.boardCard.column}`;
}

function taskTags(task: ParsedTask): string[] {
  const tags = new Set(task.memo.tags);
  for (const tag of extractTags(task.text)) tags.add(tag);
  for (const line of task.body) {
    for (const tag of extractTags(line)) tags.add(tag);
  }
  return [...tags];
}

/** 「无标签」和普通标签是互斥状态，由查询层分别处理。 */
function memoHasNoTag(memo: Memo): boolean {
  return memo.tags.every((tag) => RESERVED_TAGS.has(tag));
}

function taskHasNoTag(task: ParsedTask): boolean {
  return taskTags(task).every((tag) => RESERVED_TAGS.has(tag));
}

/** 「有图片 / 有链接」是每条结果自身的内容属性，记录和任务分别判断。 */
function memoHasAttribute(memo: Memo, attribute: HistoryAttribute): boolean {
  return attribute === "with-image" ? memo.hasImage : memo.hasLink;
}

function taskHasAttribute(task: ParsedTask, attribute: HistoryAttribute): boolean {
  const text = `${task.text}\n${task.body.join("\n")}`;
  return attribute === "with-image" ? detectImage(text) : detectLink(text);
}

function attributesMatch(
  attributes: HistoryAttribute[],
  predicate: (attribute: HistoryAttribute) => boolean
): boolean {
  return attributes.every(predicate);
}

/** 记录视图：一条 memo 一条结果；按卡片/笔记的创建或到期日期过滤。 */
export function filterHistoryRecords(
  memos: Memo[],
  query: HistoryQuery
): HistoryRecordItem[] {
  const q = parseSearchQuery(query.keyword);
  const out: HistoryRecordItem[] = [];
  for (const memo of memos) {
    if (!sourceMatches(memo, query.sources)) continue;
    if (query.untagged) {
      if (!memoHasNoTag(memo)) continue;
    } else if (!tagMatches(memo.tags, query.tags)) {
      continue;
    }
    if (!attributesMatch(query.attributes, (attr) => memoHasAttribute(memo, attr))) {
      continue;
    }

    const date = historyMemoDate(memo, query.dateField);
    if (!dateMatches(date, query.dateRanges)) continue;
    if (!matchesQuery(memoSearchable(memo), memo.tags, date || "0000-00-00", q)) {
      continue;
    }
    out.push({ memo, created: historyMemoCreated(memo), date });
  }
  return out;
}

/** 任务视图：一条任务一条结果；任务级关键词、标签、到期日/创建日、状态筛选。 */
export function filterHistoryTasks(
  memos: Memo[],
  query: HistoryQuery
): HistoryTaskItem[] {
  const q = parseSearchQuery(query.keyword);
  const out: HistoryTaskItem[] = [];
  for (const memo of memos) {
    if (!sourceMatches(memo, query.sources)) continue;
    const tasks = parseTasks(memo);
    if (!tasks.length) continue;
    for (const task of tasks) {
      if (query.statuses.length === 1) {
        const only = query.statuses[0];
        if (only === "open" && task.checked) continue;
        if (only === "done" && !task.checked) continue;
      }

      const tags = taskTags(task);
      if (query.untagged) {
        if (!taskHasNoTag(task)) continue;
      } else if (!tagMatches(tags, query.tags)) {
        continue;
      }
      if (!attributesMatch(query.attributes, (attr) => taskHasAttribute(task, attr))) {
        continue;
      }

      const date = historyTaskDate(task, query.dateField);
      if (!dateMatches(date, query.dateRanges)) continue;
      const searchable = `${task.text}\n${task.body.join("\n")}${
        memo.boardCard ? `\n${memo.boardCard.boardName}\n${memo.boardCard.column}` : ""
      }`;
      if (!matchesQuery(searchable, tags, date || "0000-00-00", q)) continue;

      out.push({ task, created: historyMemoCreated(memo), date });
    }
  }
  return out;
}

/** 标签下拉的数据源：所有非保留标签，按使用次数降序、名称升序。 */
export function collectHistoryTags(memos: Memo[]): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>();
  for (const memo of memos) {
    for (const tag of memo.tags) {
      if (RESERVED_TAGS.has(tag)) continue;
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
