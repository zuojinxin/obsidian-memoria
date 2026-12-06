// ================= 到期时间选择器（Memoria+ 新增） =================
// 参考国内待办 App（时光序 / dida）的到期面板：
//   快捷预设、迷你月历、时间（可手输、可清除、点开半小时一档列表）、
//   提醒、重复、写入 / 清除到期。
// 只负责「选」，写入文本由调用方处理：
//   📅 2026-12-08 ⏰ 09:00 🔔 提前1天 🔁 每周

import { setIcon } from "obsidian";
import { t } from "./i18n";

export interface DueValue {
  /** YYYY-MM-DD */
  date: string | null;
  /** HH:mm；null 表示只到日期（全天） */
  time: string | null;
  /** 提醒：null=不提醒，否则是 "准时" / "提前5分钟" 这类文本 */
  reminder: string | null;
  /** 重复：null=不重复，否则是 "每天" / "每周" 这类文本 */
  repeat: string | null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const fmtDate = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
};
const fmtTime = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** 把 "9:5" / "0900" / "21.30" 之类尽量解析成 HH:mm，失败返回 null */
function normalizeTime(raw: string): string | null {
  const s = raw.trim().replace(/[：.。]/g, ":");
  if (!s) return null;
  let m = s.match(/^(\d{1,2}):(\d{1,2})$/);
  if (!m) m = s.match(/^(\d{1,2})(\d{2})$/);
  if (!m) m = s.match(/^(\d{1,2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = m[2] ? Number(m[2]) : 0;
  if (h > 23 || mi > 59) return null;
  return `${pad(h)}:${pad(mi)}`;
}

const WEEK_LABELS = () => [
  t("weekday.0"),
  t("weekday.1"),
  t("weekday.2"),
  t("weekday.3"),
  t("weekday.4"),
  t("weekday.5"),
  t("weekday.6"),
];

/** 30 分钟一档，00:00 - 23:30 */
function timeSlots(): string[] {
  const out: string[] = [];
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 30) out.push(`${pad(h)}:${pad(m)}`);
  }
  return out;
}

/** 提醒：value 写进文件（中文保持可读），label 只用于显示 */
const REMIND_OPTIONS = () => [
  { value: "", label: t("duePicker.remind.none") },
  { value: "准时", label: t("duePicker.remind.onTime") },
  { value: "提前5分钟", label: t("duePicker.remind.m5") },
  { value: "提前15分钟", label: t("duePicker.remind.m15") },
  { value: "提前30分钟", label: t("duePicker.remind.m30") },
  { value: "提前1小时", label: t("duePicker.remind.h1") },
  { value: "提前1天", label: t("duePicker.remind.d1") },
  { value: "提前3天", label: t("duePicker.remind.d3") },
];

/** 重复：value 写进文件 */
const REPEAT_OPTIONS = () => [
  { value: "", label: t("duePicker.repeat.none") },
  { value: "每天", label: t("duePicker.repeat.daily") },
  { value: "每周", label: t("duePicker.repeat.weekly") },
  { value: "每月", label: t("duePicker.repeat.monthly") },
  { value: "每年", label: t("duePicker.repeat.yearly") },
  { value: "每周工作日", label: t("duePicker.repeat.weekday") },
];

export function openDuePicker(opts: {
  anchor: HTMLElement;
  initial: DueValue;
  /** 已有到期任务的日期（YYYY-MM-DD），在日历上打点 */
  dueDays: Set<string>;
  onApply: (v: DueValue | null) => void;
}): void {
  activeDocument.querySelector(".memoria-dp")?.remove();

  const state: DueValue = {
    // 打开面板默认就选中今天（参考 App），用户不用再手动点 6 号
    date: opts.initial.date ?? fmtDate(new Date()),
    time: opts.initial.time,
    reminder: opts.initial.reminder,
    repeat: opts.initial.repeat,
  };
  const today = new Date();
  const todayKey = fmtDate(today);

  let monthCursor = state.date
    ? parseDate(state.date)
    : new Date(today.getFullYear(), today.getMonth(), 1);
  monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth(), 1);

  let openRow: "time" | "remind" | "repeat" | null = null;
  /** 时间值处于手输状态 */
  let editingTime = false;
  /** 展开时若还没设过时间，给一个最近的半点作为默认值（与参考 App 一致） */
  const defaultHalfHour = () => {
    const d = new Date();
    const m = d.getMinutes() < 30 ? 0 : 30;
    return `${pad(d.getHours())}:${pad(m)}`;
  };

  const pop = activeDocument.body.createDiv({
    cls: "memoria-dp memoria-due-popover",
  });
  const rect = opts.anchor.getBoundingClientRect();
  const popW = 300;
  pop.style.left = `${Math.min(
    Math.max(8, rect.left - 60),
    window.innerWidth - popW - 12
  )}px`;
  pop.style.top = `${rect.bottom + 6}px`;

  /* ---------------- 快捷预设 ---------------- */
  const presets = pop.createDiv({ cls: "memoria-dp-presets" });
  const addPreset = (icon: string, label: string, when: Date) => {
    const b = presets.createDiv({ cls: "memoria-dp-preset" });
    const ic = b.createDiv({ cls: "memoria-dp-preset-icon" });
    setIcon(ic, icon);
    b.createDiv({ cls: "memoria-dp-preset-label", text: label });
    b.addEventListener("click", () => {
      state.date = fmtDate(when);
      state.time = fmtTime(when);
      monthCursor = new Date(when.getFullYear(), when.getMonth(), 1);
      openRow = null;
      render();
    });
  };
  const at9 = (base: Date, offsetDays: number) =>
    new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + offsetDays,
      9,
      0,
      0,
      0
    );
  /** 下个月同一天 9:00；遇到 31 号这类溢出时取目标月最后一天 */
  const atNextMonth = (base: Date) => {
    const y = base.getFullYear();
    const m = base.getMonth() + 1;
    const lastDay = new Date(y, m + 1, 0).getDate();
    return new Date(y, m, Math.min(base.getDate(), lastDay), 9, 0, 0, 0);
  };
  addPreset("sun", t("duePicker.today"), at9(today, 0));
  addPreset("sunrise", t("duePicker.tomorrow"), at9(today, 1));
  addPreset("calendar-plus", t("duePicker.week"), at9(today, 7));
  addPreset("moon", t("duePicker.nextMonth"), atNextMonth(today));

  /* ---------------- 月历 ---------------- */
  const cal = pop.createDiv({ cls: "memoria-dp-cal" });
  const calHead = cal.createDiv({ cls: "memoria-dp-cal-head" });
  const prevBtn = calHead.createDiv({ cls: "memoria-dp-nav" });
  setIcon(prevBtn, "chevron-left");
  const monthLabel = calHead.createDiv({ cls: "memoria-dp-month" });
  const nextBtn = calHead.createDiv({ cls: "memoria-dp-nav" });
  setIcon(nextBtn, "chevron-right");

  const weekHead = cal.createDiv({ cls: "memoria-dp-week" });
  for (const w of WEEK_LABELS())
    weekHead.createDiv({ cls: "memoria-dp-wday", text: w });

  const grid = cal.createDiv({ cls: "memoria-dp-grid" });

  /* ---------------- 行区域 ---------------- */
  const rows = pop.createDiv({ cls: "memoria-dp-rows" });

  /* ---------------- 底部按钮 ---------------- */
  const foot = pop.createDiv({ cls: "memoria-dp-foot" });
  const okBtn = foot.createEl("button", {
    cls: "memoria-dp-btn mod-cta",
    text: t("duePicker.ok"),
  });
  const clearBtn = foot.createEl("button", {
    cls: "memoria-dp-btn",
    text: t("duePicker.clear"),
  });

  /* ---------------- 行构建 ---------------- */
  const rowIcon = (parent: HTMLElement, icon: string) => {
    const ic = parent.createDiv({ cls: "memoria-dp-row-icon" });
    setIcon(ic, icon);
  };

  /** 时间行：显示时是纯文本，点文本改成手输；行点击展开半小时列表 */
  const buildTimeRow = () => {
    const row = rows.createDiv({ cls: "memoria-dp-row memoria-dp-timerow" });
    if (openRow === "time") row.addClass("is-open");
    if (state.time) row.addClass("has-value");
    rowIcon(row, "clock");
    row.createDiv({ cls: "memoria-dp-row-label", text: t("duePicker.timeRow") });

    const val = row.createDiv({ cls: "memoria-dp-row-value" });
    if (editingTime) {
      const input = val.createEl("input", {
        cls: "memoria-dp-input",
        type: "text",
        attr: { inputmode: "numeric" },
      });
      input.value = state.time ?? "";
      const len = input.value.length;
      window.setTimeout(() => {
        if (!input.isConnected) return;
        input.focus();
        input.setSelectionRange(len, len);
      }, 0);
      input.addEventListener("input", () => {
        const normalized = normalizeTime(input.value);
        if (normalized) state.time = normalized;
      });
      input.addEventListener("blur", () => {
        // 面板重渲染会移除 input，此时不要用旧值覆盖刚选中的时间
        if (!input.isConnected || !editingTime) return;
        state.time = normalizeTime(input.value);
        editingTime = false;
        render();
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          input.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          editingTime = false;
          render();
        }
      });
    } else if (state.time) {
      const txt = val.createDiv({
        cls: "memoria-dp-time-text",
        text: state.time,
      });
      txt.setAttr("title", t("duePicker.timeRow"));
      txt.addEventListener("click", (e) => {
        e.stopPropagation();
        editingTime = true;
        openRow = "time";
        render();
      });
    }

    row.dataset.row = "time";
    // 用 mousedown 而不是 click：手输框失焦会重渲染整行，click 阶段元素已不在文档里
    row.addEventListener("mousedown", (e) => {
      const target = e.target as HTMLElement;
      if (target.closest(".memoria-dp-x")) return;
      if (target.closest(".memoria-dp-time-text")) return;
      if (target.closest("input")) return;
      e.preventDefault();
      if (openRow === "time") {
        // 收起时保留当前时间（含展开时自动填的默认值）
        openRow = null;
        editingTime = false;
        render();
        return;
      }
      if (!state.time) state.time = defaultHalfHour();
      openRow = "time";
      render();
    });

    if (state.time) {
      const x = row.createDiv({ cls: "memoria-dp-x", text: "×" });
      x.setAttr("title", t("duePicker.clearTime"));
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        state.time = null;
        editingTime = false;
        openRow = null;
        render();
      });
    }
    if (openRow !== "time") {
      const chev = row.createDiv({ cls: "memoria-dp-row-chev" });
      setIcon(chev, "chevron-right");
    }

    if (openRow === "time") buildTimeList(row);
    return row;
  };

  /** 半小时一档的时间列表，紧跟在行下方 */
  const buildTimeList = (rowEl: HTMLElement) => {
    void rowEl;
    const list = rows.createDiv({
      cls: "memoria-dp-list memoria-dp-timelist-inline",
    });
    const current = state.time;
    const anchorTime = current ?? fmtTime(today);
    const [ah, am] = anchorTime.split(":").map(Number);
    const anchorMin = ah * 60 + am;
    const items: HTMLElement[] = [];
    for (const slot of timeSlots()) {
      const item = list.createDiv({ cls: "memoria-dp-item", text: slot });
      items.push(item);
      if (slot === current) {
        item.addClass("is-sel");
        const check = item.createDiv({ cls: "memoria-dp-check" });
        setIcon(check, "check");
      }
      item.addEventListener("mousedown", (e) => {
        // mousedown 选中：即使时间值正在手输，也不会被 blur 重渲染吞掉这一次点击
        e.preventDefault();
        state.time = slot;
        editingTime = false;
        openRow = null;
        render();
      });
    }
    // 打开时滚到当前时间（没有就滚到最近的半点）
    let nearest = 0;
    let best = Infinity;
    timeSlots().forEach((slot, i) => {
      const [h, m] = slot.split(":").map(Number);
      const d = Math.abs(h * 60 + m - anchorMin);
      if (d < best) {
        best = d;
        nearest = i;
      }
    });
    window.setTimeout(() => {
      items[nearest]?.scrollIntoView({ block: "center" });
    }, 0);
  };

  /** 普通选项行：label + 当前值 + 箭头，点击展开选项列表 */
  const buildOptionRow = (
    key: "remind" | "repeat",
    label: string,
    icon: string,
    options: Array<{ value: string; label: string }>,
    getValue: () => string | null,
    setValue: (v: string | null) => void
  ) => {
    const row = rows.createDiv({ cls: "memoria-dp-row" });
    if (openRow === key) row.addClass("is-open");
    rowIcon(row, icon);
    row.createDiv({ cls: "memoria-dp-row-label", text: label });
    const value = getValue();
    if (value) {
      const current = options.find((o) => o.value === value);
      row.addClass("has-value");
      row.createDiv({ cls: "memoria-dp-row-value", text: current?.label ?? value });
    } else {
      row.createDiv({ cls: "memoria-dp-row-value is-empty" });
    }
    const chev = row.createDiv({ cls: "memoria-dp-row-chev" });
    setIcon(chev, "chevron-right");
    row.addEventListener("click", () => {
      openRow = openRow === key ? null : key;
      render();
    });

    if (openRow === key) {
      const list = rows.createDiv({ cls: "memoria-dp-list" });
      for (const opt of options) {
        const item = list.createDiv({ cls: "memoria-dp-item", text: opt.label });
        const isNone = opt.value === "";
        const selected = isNone ? !value : value === opt.value;
        if (selected) {
          item.addClass("is-sel");
          const check = item.createDiv({ cls: "memoria-dp-check" });
          setIcon(check, "check");
        }
        item.addEventListener("click", () => {
          setValue(isNone ? null : opt.value);
          openRow = null;
          render();
        });
      }
    }
  };

  const buildRows = () => {
    rows.empty();
    buildTimeRow();
    buildOptionRow(
      "remind",
      t("duePicker.remind"),
      "bell",
      REMIND_OPTIONS(),
      () => state.reminder,
      (v) => {
        state.reminder = v;
      }
    );
    buildOptionRow(
      "repeat",
      t("duePicker.repeat"),
      "repeat",
      REPEAT_OPTIONS(),
      () => state.repeat,
      (v) => {
        state.repeat = v;
      }
    );
  };

  /* ---------------- 渲染 ---------------- */
  const renderCalendar = () => {
    monthLabel.setText(
      t("duePicker.monthLabel", {
        year: String(monthCursor.getFullYear()),
        month: String(monthCursor.getMonth() + 1),
      })
    );
    grid.empty();

    const first = new Date(monthCursor.getFullYear(), monthCursor.getMonth(), 1);
    const startDow = first.getDay();
    const daysInMonth = new Date(
      monthCursor.getFullYear(),
      monthCursor.getMonth() + 1,
      0
    ).getDate();
    const prevMonthDays = new Date(
      monthCursor.getFullYear(),
      monthCursor.getMonth(),
      0
    ).getDate();
    const totalRows = Math.ceil((startDow + daysInMonth) / 7);
    const totalCells = totalRows * 7;

    for (let i = 0; i < totalCells; i++) {
      const offset = i - startDow;
      let cellDate: Date;
      let out = false;
      if (offset < 0) {
        cellDate = new Date(
          monthCursor.getFullYear(),
          monthCursor.getMonth() - 1,
          prevMonthDays + offset + 1
        );
        out = true;
      } else if (offset >= daysInMonth) {
        cellDate = new Date(
          monthCursor.getFullYear(),
          monthCursor.getMonth() + 1,
          offset - daysInMonth + 1
        );
        out = true;
      } else {
        cellDate = new Date(
          monthCursor.getFullYear(),
          monthCursor.getMonth(),
          offset + 1
        );
      }
      const key = fmtDate(cellDate);
      const cell = grid.createDiv({ cls: "memoria-dp-cell" });
      if (out) cell.addClass("is-out");
      if (key === todayKey) cell.addClass("is-today");
      if (key === state.date) cell.addClass("is-sel");
      cell.createDiv({ cls: "memoria-dp-num", text: String(cellDate.getDate()) });
      if (opts.dueDays.has(key)) cell.createDiv({ cls: "memoria-dp-dot" });
      if (!out) {
        cell.addEventListener("click", () => {
          state.date = key;
          render();
        });
      }
    }
  };

  const render = () => {
    buildRows();
    renderCalendar();
  };

  prevBtn.addEventListener("click", () => {
    monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() - 1, 1);
    render();
  });
  nextBtn.addEventListener("click", () => {
    monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() + 1, 1);
    render();
  });

  okBtn.addEventListener("click", () => {
    if (!state.date && (state.time || state.reminder || state.repeat)) {
      // 只设了时间/提醒/重复却没挑日期：按今天算，避免写回时把到期整个清掉
      state.date = fmtDate(new Date());
    }
    if (!state.date) {
      opts.onApply(null);
      pop.remove();
      return;
    }
    opts.onApply({
      date: state.date,
      time: state.time,
      reminder: state.reminder,
      repeat: state.repeat,
    });
    pop.remove();
  });
  clearBtn.addEventListener("click", () => {
    opts.onApply(null);
    pop.remove();
  });

  // 点外面关闭
  const onDocDown = (e: MouseEvent) => {
    if (!pop.contains(e.target as Node) && e.target !== opts.anchor) {
      pop.remove();
      activeDocument.removeEventListener("mousedown", onDocDown, true);
    }
  };
  window.setTimeout(
    () => activeDocument.addEventListener("mousedown", onDocDown, true),
    0
  );

  render();
}
