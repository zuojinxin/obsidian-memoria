// ================= 卡片「更多操作」菜单 =================
// 笔记卡、任务卡、看板来源卡片共用同一套分组和视觉顺序：
//   状态（置顶 / 收藏）→ 内容操作（编辑 / 打开 / 复制 / 导出）→ 归档 / 删除
// 具体动作由调用方按卡片类型提供，避免各入口各写一套菜单导致顺序和图标漂移。

import { Menu } from "obsidian";

export interface CardMenuAction {
  title: string;
  icon: string;
  onClick: () => void | Promise<void>;
}

export interface CardMenuOptions {
  /** 置顶、收藏等状态型操作 */
  state?: CardMenuAction[];
  /** 编辑、打开、复制、导出等内容型操作 */
  content?: CardMenuAction[];
  /** 归档、删除等收尾操作 */
  destructive?: CardMenuAction[];
}

export function showCardMenu(
  evt: MouseEvent,
  options: CardMenuOptions
): void {
  const groups = [options.state, options.content, options.destructive]
    .filter((group): group is CardMenuAction[] => Boolean(group?.length));

  if (!groups.length) return;

  const menu = new Menu();
  groups.forEach((group, groupIndex) => {
    if (groupIndex > 0) menu.addSeparator();
    for (const action of group) {
      menu.addItem((item) =>
        item
          .setTitle(action.title)
          .setIcon(action.icon)
          .onClick(() => void action.onClick())
      );
    }
  });
  menu.showAtMouseEvent(evt);
}
