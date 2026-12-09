// ================= Memoria 收件箱完成记录 =================
// 「已完成」列显示全部完成卡；这里只做视图层聚合，
// 不删除、不改写源 memo：源笔记仍然保留，取消勾选后卡片会回到待办。

import { App, TFile } from "obsidian";
import { Memo } from "./types";
import { parseTasks } from "./tasks";

export interface InboxDoneEntry {
  memo: Memo;
  /** 完成时间（近似值）：源文件最后修改时间；缺失时退回 memo 时间。 */
  completedAt: number;
}

export interface InboxDoneState {
  /** 还有未完成任务的卡片。 */
  todo: Memo[];
  /** 全部完成卡片，显示在「已完成」列。 */
  done: InboxDoneEntry[];
}

function memoCompletedAt(app: App, memo: Memo): number {
  const file = app.vault.getAbstractFileByPath(memo.file);
  if (file instanceof TFile) return file.stat.mtime;
  return memo.datetime.getTime();
}

/** 收件箱归档 key：源 memo 在文件中的位置；归档不删除源 memo。 */
export function inboxMemoKey(memo: Memo): string {
  return `${memo.file}|${memo.date}|${memo.time}|${memo.range[0]}`;
}

/**
 * 汇总收件箱的待办与完成记录。
 * archivedKeys 只影响收件箱展示；源 memo 仍保留在全部笔记 / 历史里。
 */
export function collectInboxDone(
  memos: Memo[],
  app: App,
  archivedKeys: ReadonlySet<string> = new Set(),
  onArchivedOpen?: (key: string) => void
): InboxDoneState {
  const todo: Memo[] = [];
  const done: InboxDoneEntry[] = [];

  for (const memo of memos) {
    const tasks = parseTasks(memo);
    if (!tasks.length) continue;
    const key = inboxMemoKey(memo);
    if (tasks.some((task) => !task.checked)) {
      // 归档后如果又从源笔记里取消勾选，让卡片回到待办，避免“消失”。
      if (archivedKeys.has(key)) onArchivedOpen?.(key);
      todo.push(memo);
      continue;
    }
    if (archivedKeys.has(key)) continue;
    done.push({
      memo,
      completedAt: memoCompletedAt(app, memo),
    });
  }

  // 完成时间优先；同一文件里完成的多张卡共享 mtime 时，用 memo 时间兜底。
  done.sort(
    (a, b) =>
      b.completedAt - a.completedAt ||
      b.memo.datetime.getTime() - a.memo.datetime.getTime()
  );
  todo.sort((a, b) => b.datetime.getTime() - a.datetime.getTime());

  return { todo, done };
}
