// ================= 待办任务解析（Memoria+ 新增） =================
// 把 memo 正文里的 `- [ ]` / `- [x]` 拆成一条条任务，并从文本里解析
// 到期日（📅 / 📆）、到期时间（⏰）与优先级（🔺⏫🔼🔽⏬，兼容 Obsidian Tasks 语法）。

import { Memo, PIN_TAG, RESERVED_TAGS, STAR_TAG } from "./types";
import { extractTags, fmtDate, stripMemoTags } from "./parser";

export type TaskPriority = "highest" | "high" | "medium" | "low" | "lowest" | "none";

export interface ParsedTask {
  /** 所属 memo（用于打开原文 / 定位文件） */
  memo: Memo;
  /** 任务正文（已去掉复选框与日期/优先级标记），用于展示 */
  text: string;
  /** 原始任务行（去掉缩进），用于在文件里精确定位 */
  rawText: string;
  /** 任务下面缩进的正文行 */
  body: string[];
  /** 复选框状态 */
  checked: boolean;
  /** 缩进层级，用于展示嵌套 */
  indent: number;
  /** 到期日 YYYY-MM-DD */
  due: string | null;
  /** 到期时间 HH:mm */
  dueTime: string | null;
  /** 时间段结束 HH:mm（⏰ 09:00-11:00），没有则为 null */
  dueEndTime: string | null;
  /** 提醒："准时" / "提前1天" 等，没有则为 null */
  reminder: string | null;
  /** 重复：每天 / 每周 / 每月 / 每年 / 每周工作日，没有则为 null */
  repeat: string | null;
  /** 优先级 */
  priority: TaskPriority;
  /** 任务行是否带 #置顶 */
  isPinned: boolean;
  /** 任务行是否带 #收藏 */
  isStarred: boolean;
}

/** 任务行：允许 - * + 三种列表符号，允许前置缩进 */
const TASK_LINE_RE = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/;
const DUE_RE = /(?:📅|📆)\s*(\d{4}-\d{2}-\d{2})/;
const DUE_TIME_RE = /(?:⏰|🕘)\s*(\d{1,2}:\d{2})(?:\s*[-–~]\s*(\d{1,2}:\d{2}))?/;
/** 提醒标记：🔔 准时 / 🔔 提前1天 */
const REMIND_RE = /(?:🔔|🔕)\s*(准时|提前\d+(?:分钟|小时|天))/;
/** 重复标记：🔁 每天 / 🔁 每周工作日（工作日要放在每周前面） */
const REPEAT_RE = /(?:🔁|🔂)\s*(每周工作日|每天|每周|每月|每年)/;

const PRIORITY_MARKS: Array<{ mark: string; value: TaskPriority }> = [
  { mark: "🔺", value: "highest" },
  { mark: "⏫", value: "high" },
  { mark: "🔼", value: "medium" },
  { mark: "🔽", value: "low" },
  { mark: "⏬", value: "lowest" },
];

export const PRIORITY_LABEL: Record<TaskPriority, string> = {
  highest: "最高",
  high: "高",
  medium: "中",
  low: "低",
  lowest: "最低",
  none: "无",
};

export const PRIORITY_ORDER: Record<TaskPriority, number> = {
  highest: 0,
  high: 1,
  medium: 2,
  none: 3,
  low: 4,
  lowest: 5,
};

/** 解析单条 memo 中的所有任务 */
export function parseTasks(memo: Memo): ParsedTask[] {
  const out: ParsedTask[] = [];
  const lines = memo.content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(TASK_LINE_RE);
    if (!m) continue;
    const rawText = m[3];
    const indent = m[1].length;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) continue;
      if (TASK_LINE_RE.test(line)) break;
      if (/^\s*-\s+\d{1,2}:\d{2}\s*$/.test(line)) break;
      if (/^#{1,6}\s/.test(line)) break;
      const lineIndent = line.match(/^(\s*)/)?.[1].length ?? 0;
      if (lineIndent <= indent) break;
      body.push(line.trim());
    }
    const dueMatch = rawText.match(DUE_RE);
    const timeMatch = rawText.match(DUE_TIME_RE);
    let priority: TaskPriority = "none";
    for (const p of PRIORITY_MARKS) {
      if (rawText.includes(p.mark)) {
        priority = p.value;
        break;
      }
    }
    const text = stripTaskMarkers(
      stripMemoTags(rawText, RESERVED_TAGS).text
    );
    const taskTags = extractTags(rawText);
    out.push({
      memo,
      text: text || "（无内容）",
      rawText,
      body,
      checked: m[2].toLowerCase() === "x",
      indent: Math.max(0, Math.floor(indent / 2)),
      due: dueMatch ? dueMatch[1] : null,
      dueTime: timeMatch ? timeMatch[1].padStart(5, "0") : null,
      dueEndTime: timeMatch?.[2] ? timeMatch[2].padStart(5, "0") : null,
      reminder: rawText.match(REMIND_RE)?.[1] ?? null,
      repeat: rawText.match(REPEAT_RE)?.[1] ?? null,
      priority,
      isPinned: taskTags.includes(PIN_TAG),
      isStarred: taskTags.includes(STAR_TAG),
    });
  }
  return out;
}

/** 解析单行任务正文里的到期 / 提醒 / 重复（看板卡片复用） */
export function parseTaskRaw(raw: string): {
  due: string | null;
  dueTime: string | null;
  dueEndTime: string | null;
  reminder: string | null;
  repeat: string | null;
} {
  const due = raw.match(DUE_RE);
  const time = raw.match(DUE_TIME_RE);
  return {
    due: due ? due[1] : null,
    dueTime: time ? time[1].padStart(5, "0") : null,
    dueEndTime: time?.[2] ? time[2].padStart(5, "0") : null,
    reminder: raw.match(REMIND_RE)?.[1] ?? null,
    repeat: raw.match(REPEAT_RE)?.[1] ?? null,
  };
}

/** 去掉到期 / 时间 / 提醒 / 重复标记，保留正文与优先级（看板卡片保存用） */
export function stripDueMarkers(raw: string): string {
  return raw
    .replace(new RegExp(DUE_RE.source, "g"), "")
    .replace(new RegExp(DUE_TIME_RE.source, "g"), "")
    .replace(new RegExp(REMIND_RE.source, "g"), "")
    .replace(new RegExp(REPEAT_RE.source, "g"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** 去掉日期 / 时间 / 提醒 / 重复 / 优先级标记，只留可读文本 */
export function stripTaskMarkers(text: string): string {
  let out = text
    .replace(new RegExp(DUE_RE.source, "g"), "")
    .replace(new RegExp(DUE_TIME_RE.source, "g"), "")
    .replace(new RegExp(REMIND_RE.source, "g"), "")
    .replace(new RegExp(REPEAT_RE.source, "g"), "");
  for (const p of PRIORITY_MARKS) {
    out = out.split(p.mark).join("");
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

/** 把到期信息写成可插入文本的 token */
export function formatDueToken(
  date: string,
  time?: string | null,
  endTime?: string | null,
  reminder?: string | null,
  repeat?: string | null
): string {
  let out = `📅 ${date}`;
  if (time) out += endTime ? ` ⏰ ${time}-${endTime}` : ` ⏰ ${time}`;
  if (reminder) out += ` 🔔 ${reminder}`;
  if (repeat) out += ` 🔁 ${repeat}`;
  return out;
}

/** 到期日的短标签：今天 / 明天 / 昨天 / 后天 / 12月7日 */
export function formatDueDay(date: string | null, now: Date = new Date()): string {
  if (!date) return "";
  const shift = (days: number) =>
    fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
  if (date === shift(0)) return "今天";
  if (date === shift(1)) return "明天";
  if (date === shift(-1)) return "昨天";
  if (date === shift(2)) return "后天";
  const [, month, day] = date.split("-");
  return `${Number(month)}月${Number(day)}日`;
}

/** 到期日相对今天的天数差：负数=已逾期，0=今天 */
export function dueDayOffset(date: string | null, now: Date = new Date()): number | null {
  if (!date) return null;
  const [y, m, d] = date.split("-").map(Number);
  const target = new Date(y, (m ?? 1) - 1, d ?? 1).getTime();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((target - base) / 86400000);
}

/** 取一行任务原文里的到期日与重复规则 */
export function taskMeta(raw: string): {
  due: string | null;
  repeat: string | null;
} {
  return {
    due: raw.match(DUE_RE)?.[1] ?? null,
    repeat: raw.match(REPEAT_RE)?.[1] ?? null,
  };
}

/** 把一行任务原文里的到期日替换成新日期（保留时间/提醒/重复/优先级） */
export function setRawDue(raw: string, date: string): string {
  return raw.replace(DUE_RE, `📅 ${date}`);
}

/** 提醒偏移（分钟）；准时 = 0 */export function reminderOffsetMinutes(reminder: string): number {
  if (reminder === "提前1天") return 24 * 60;
  if (reminder === "提前3天") return 72 * 60;
  if (reminder === "提前1小时") return 60;
  if (reminder === "提前5分钟") return 5;
  if (reminder === "提前15分钟") return 15;
  if (reminder === "提前30分钟") return 30;
  return 0;
}

/** 计算下次重复的日期（YYYY-MM-DD） */
export function nextOccurrenceDate(due: string, rule: string): string {
  const [y, m, d] = due.split("-").map(Number);
  const base = new Date(y, m - 1, d);
  const pad = (n: number) => String(n).padStart(2, "0");
  const fmt = (dt: Date) =>
    `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;

  if (rule === "每天") {
    base.setDate(base.getDate() + 1);
    return fmt(base);
  }
  if (rule === "每周") {
    base.setDate(base.getDate() + 7);
    return fmt(base);
  }
  if (rule === "每月") {
    const day = base.getDate();
    const next = new Date(base.getFullYear(), base.getMonth() + 1, 1);
    const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
    next.setDate(Math.min(day, lastDay));
    return fmt(next);
  }
  if (rule === "每年") {
    const next = new Date(base.getFullYear() + 1, base.getMonth(), base.getDate());
    return fmt(next);
  }
  // 每周工作日：往后找最近的工作日
  do {
    base.setDate(base.getDate() + 1);
  } while (base.getDay() === 0 || base.getDay() === 6);
  return fmt(base);
}

export type TaskBucket = "overdue" | "today" | "tomorrow" | "week" | "later" | "none";

export const BUCKET_ORDER: TaskBucket[] = ["overdue", "today", "tomorrow", "week", "later", "none"];

/** 判断任务落在哪个时间桶 */
export function bucketOf(task: ParsedTask, today = new Date()): TaskBucket {
  if (!task.due) return "none";
  const todayStr = fmtDate(today);
  if (task.due < todayStr) return "overdue";
  if (task.due === todayStr) return "today";
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (task.due === fmtDate(tomorrow)) return "tomorrow";
  const weekEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
  if (task.due < fmtDate(weekEnd)) return "week";
  return "later";
}

/** 同桶内排序：先按日期时间，再按优先级 */
export function compareTasks(a: ParsedTask, b: ParsedTask): number {
  const da = `${a.due ?? "9999-99-99"} ${a.dueTime ?? "99:99"}`;
  const db = `${b.due ?? "9999-99-99"} ${b.dueTime ?? "99:99"}`;
  if (da !== db) return da < db ? -1 : 1;
  const pa = PRIORITY_ORDER[a.priority];
  const pb = PRIORITY_ORDER[b.priority];
  if (pa !== pb) return pa - pb;
  return a.text.localeCompare(b.text, "zh-CN");
}

/** 收集 memos 里的全部未完成任务，按时间桶分组并排好序 */
export function collectOpenTasks(
  memos: Memo[],
  extraTasks: ParsedTask[] = []
): Map<TaskBucket, ParsedTask[]> {
  const map = new Map<TaskBucket, ParsedTask[]>();
  for (const b of BUCKET_ORDER) map.set(b, []);
  const push = (task: ParsedTask) => {
    if (task.checked) return;
    map.get(bucketOf(task))!.push(task);
  };
  for (const memo of memos) {
    for (const task of parseTasks(memo)) push(task);
  }
  for (const task of extraTasks) push(task);
  for (const b of BUCKET_ORDER) map.get(b)!.sort(compareTasks);
  return map;
}
