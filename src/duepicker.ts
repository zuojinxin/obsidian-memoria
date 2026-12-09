// ================= 到期时间选择器（Memoria+） =================
// 回到用户更顺手的「上一版」交互：
//   快捷预设 → 日历 → 时间 / 提醒 / 重复三行 → 底部确认
// 时间行点开后在原位展开时间列表；不再用「日期/时间」分段和一堆 chip。
// 只负责「选」，写入文本由调用方处理：
//   📅 2026-12-08 ⏰ 09:00 🔔 提前1天 🔁 每周

import { setIcon } from "obsidian";
import { t } from "./i18n";
import { openPopover, PopoverApi } from "./popover";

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

/** 把 HH:mm 转成当天分钟数，便于在半小时列表里找最近项 */
function parseTimeToMinutes(raw: string): number | null {
  const normalized = normalizeTime(raw);
  if (!normalized) return null;
  const [h, m] = normalized.split(":").map(Number);
  return h * 60 + m;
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

/** 提醒：value 写进文件（中文保持可读），label 是列表里的文案 */
const REMIND_OPTIONS = () => [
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
  { value: "每天", label: t("duePicker.repeat.daily") },
  { value: "每周", label: t("duePicker.repeat.weekly") },
  { value: "每月", label: t("duePicker.repeat.monthly") },
  { value: "每年", label: t("duePicker.repeat.yearly") },
  { value: "每周工作日", label: t("duePicker.repeat.weekday") },
];

function labelOf(
  options: Array<{ value: string; label: string }>,
  value: string | null
): string {
  if (!value) return "";
  return options.find((o) => o.value === value)?.label ?? value;
}

export function openDuePicker(opts: {
  anchor: HTMLElement;
  initial: DueValue;
  /** 已有到期任务的日期（YYYY-MM-DD），在日历上打点 */
  dueDays: Set<string>;
  onApply: (v: DueValue | null) => void;
}): void {
  const today = new Date();
  const todayKey = fmtDate(today);

  const state: DueValue = {
    // 打开面板默认选中今天，用户不用先手动点今天
    date: opts.initial.date ?? todayKey,
    time: opts.initial.time,
    reminder: opts.initial.reminder,
    repeat: opts.initial.repeat,
  };

  let monthCursor = state.date
    ? parseDate(state.date)
    : new Date(today.getFullYear(), today.getMonth(), 1);
  monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth(), 1);

  let expanded: "time" | "remind" | "repeat" | null = null;
  let api: PopoverApi | null = null;
  let calendarHost!: HTMLElement;
  let rowsHost!: HTMLElement;
  const presetButtons: Array<{ el: HTMLElement; key: string }> = [];

  const sync = () => {
    renderCalendar();
    renderRows();
    for (const p of presetButtons) p.el.toggleClass("is-active", p.key === state.date);
    window.setTimeout(() => api?.reposition(), 0);
  };

  const apply = (value: DueValue | null) => {
    api?.close();
    opts.onApply(value);
  };

  const clearAll = () => {
    state.date = null;
    state.time = null;
    state.reminder = null;
    state.repeat = null;
  };

  /* ---------------- 日历 ---------------- */
  function renderCalendar(): void {
    calendarHost.empty();
    const head = calendarHost.createDiv({ cls: "memoria-dp-cal-head" });
    const prevBtn = head.createEl("button", {
      cls: "memoria-dp-nav",
      attr: { type: "button", "aria-label": "上个月" },
    });
    setIcon(prevBtn, "chevron-left");
    head.createDiv({
      cls: "memoria-dp-month",
      text: t("duePicker.monthLabel", {
        year: String(monthCursor.getFullYear()),
        month: String(monthCursor.getMonth() + 1),
      }),
    });
    const nextBtn = head.createEl("button", {
      cls: "memoria-dp-nav",
      attr: { type: "button", "aria-label": "下个月" },
    });
    setIcon(nextBtn, "chevron-right");
    prevBtn.addEventListener("click", () => {
      monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() - 1, 1);
      sync();
    });
    nextBtn.addEventListener("click", () => {
      monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() + 1, 1);
      sync();
    });

    const weekHead = calendarHost.createDiv({ cls: "memoria-dp-week" });
    for (const w of WEEK_LABELS())
      weekHead.createDiv({ cls: "memoria-dp-wday", text: w });

    const grid = calendarHost.createDiv({ cls: "memoria-dp-grid" });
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
    const totalCells = Math.ceil((startDow + daysInMonth) / 7) * 7;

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
      const cell = grid.createEl("button", {
        cls: "memoria-dp-cell",
        attr: { type: "button", "aria-label": key },
      });
      if (out) cell.addClass("is-out");
      if (key === todayKey) cell.addClass("is-today");
      if (key === state.date) cell.addClass("is-sel");
      cell.createDiv({ cls: "memoria-dp-num", text: String(cellDate.getDate()) });
      if (opts.dueDays.has(key)) cell.createDiv({ cls: "memoria-dp-dot" });
      cell.addEventListener("click", () => {
        state.date = key;
        monthCursor = new Date(cellDate.getFullYear(), cellDate.getMonth(), 1);
        sync();
      });
    }
  }

  /* ---------------- 时间 / 提醒 / 重复 三行 ---------------- */
  function renderRows(): void {
    rowsHost.empty();

    const addRow = (
      section: "time" | "remind" | "repeat",
      icon: string,
      label: string,
      value: string,
      muted: boolean
    ) => {
      const isOpen = expanded === section;
      const isSetTime = section === "time" && !muted;
      const row = rowsHost.createDiv({
        cls: `memoria-dp-legacy-row${isOpen ? " is-open" : ""}${
          isSetTime ? " is-set" : ""
        }`,
      });
      const main = row.createEl("button", {
        cls: "memoria-dp-legacy-row-main",
        attr: { type: "button", "aria-expanded": String(isOpen) },
      });
      const iconEl = main.createSpan({ cls: "memoria-dp-legacy-row-icon" });
      setIcon(iconEl, icon);
      main.createSpan({ cls: "memoria-dp-legacy-row-label", text: label });
      main.createSpan({
        cls: `memoria-dp-legacy-row-value${muted ? " is-muted" : ""}`,
        text: value,
      });
      const chevron = main.createSpan({ cls: "memoria-dp-legacy-row-chevron" });
      setIcon(chevron, isOpen ? "chevron-down" : "chevron-right");
      main.addEventListener("click", () => {
        expanded = expanded === section ? null : section;
        sync();
      });

      // 时间已设置时，悬停显示 ×，一键清除；不打开时间列表
      if (section === "time" && state.time) {
        const clear = row.createEl("button", {
          cls: "memoria-dp-legacy-row-clear",
          attr: {
            type: "button",
            "aria-label": t("duePicker.clearTime"),
            title: t("duePicker.clearTime"),
          },
        });
        setIcon(clear, "x");
        clear.addEventListener("click", (evt) => {
          evt.stopPropagation();
          state.time = null;
          expanded = null;
          sync();
        });
      }

      if (isOpen && section === "time") renderTimePanel(row);
      if (isOpen && section === "remind") renderChoicePanel(row, "remind");
      if (isOpen && section === "repeat") renderChoicePanel(row, "repeat");
    };

    addRow(
      "time",
      "clock",
      t("duePicker.timeRow"),
      state.time ?? "",
      !state.time
    );
    addRow(
      "remind",
      "bell",
      t("duePicker.remind"),
      state.reminder ? labelOf(REMIND_OPTIONS(), state.reminder) : "",
      !state.reminder
    );
    addRow(
      "repeat",
      "repeat",
      t("duePicker.repeat"),
      state.repeat ? labelOf(REPEAT_OPTIONS(), state.repeat) : "",
      !state.repeat
    );
  }

  function renderTimePanel(row: HTMLElement): void {
    const panel = row.createDiv({ cls: "memoria-dp-legacy-expand memoria-dp-legacy-time" });

    // 手动输入时间，保留上一版的灵活性
    const inputRow = panel.createDiv({ cls: "memoria-dp-legacy-time-input-row" });
    const inputIcon = inputRow.createSpan({ cls: "memoria-dp-legacy-row-icon" });
    setIcon(inputIcon, "clock");
    const input = inputRow.createEl("input", {
      cls: "memoria-dp-legacy-time-input",
      type: "text",
      attr: {
        inputmode: "numeric",
        placeholder: "HH:mm",
        "aria-label": t("duePicker.timeRow"),
      },
    });
    input.value = state.time ?? "";
    const commit = () => {
      const normalized = normalizeTime(input.value);
      if (normalized) state.time = normalized;
      else input.value = state.time ?? "";
    };
    input.addEventListener("input", () => {
      const normalized = normalizeTime(input.value);
      if (normalized) state.time = normalized;
    });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      commit();
      input.blur();
    });
    input.addEventListener("blur", commit);

    const list = panel.createDiv({ cls: "memoria-dp-legacy-time-scroll" });
    let selected: HTMLElement | null = null;
    const fallback = state.time ?? fmtTime(new Date());
    for (const slot of timeSlots()) {
      const item = list.createEl("button", {
        cls: "memoria-dp-legacy-time-item",
        attr: { type: "button" },
      });
      item.createSpan({ text: slot });
      if (slot === state.time) {
        item.addClass("is-sel");
        const check = item.createSpan({ cls: "memoria-dp-legacy-time-check" });
        setIcon(check, "check");
        selected = item;
      }
      item.addEventListener("click", () => {
        state.time = slot;
        expanded = null;
        sync();
      });
    }
    let scrollTarget: HTMLElement | null = selected;
    if (!scrollTarget) {
      const target = parseTimeToMinutes(fallback);
      if (target != null) {
        let bestDiff = Number.POSITIVE_INFINITY;
        for (const el of Array.from(
          list.querySelectorAll<HTMLElement>(".memoria-dp-legacy-time-item")
        )) {
          const minutes = parseTimeToMinutes(el.innerText.trim());
          if (minutes == null) continue;
          const diff = Math.abs(minutes - target);
          if (diff < bestDiff) {
            bestDiff = diff;
            scrollTarget = el;
          }
        }
      }
    }
    window.requestAnimationFrame(() => {
      if (!scrollTarget?.isConnected) return;
      const listRect = list.getBoundingClientRect();
      const itemRect = scrollTarget.getBoundingClientRect();
      list.scrollTop +=
        itemRect.top -
        listRect.top -
        (list.clientHeight - itemRect.height) / 2;
    });
  }

  function renderChoicePanel(
    row: HTMLElement,
    kind: "remind" | "repeat"
  ): void {
    const panel = row.createDiv({
      cls: `memoria-dp-legacy-expand memoria-dp-legacy-choice-${kind}`,
    });
    const list = panel.createDiv({ cls: "memoria-dp-legacy-choice-scroll" });
    const options =
      kind === "remind"
        ? [{ value: null as string | null, label: t("duePicker.remind.none") }, ...REMIND_OPTIONS()]
        : [{ value: null as string | null, label: t("duePicker.repeat.none") }, ...REPEAT_OPTIONS()];
    const current = kind === "remind" ? state.reminder : state.repeat;
    for (const option of options) {
      const item = list.createEl("button", {
        cls: "memoria-dp-legacy-choice-item",
        attr: { type: "button" },
      });
      item.createSpan({ text: option.label });
      if (option.value === current) {
        item.addClass("is-sel");
        const check = item.createSpan({ cls: "memoria-dp-legacy-time-check" });
        setIcon(check, "check");
      }
      item.addEventListener("click", () => {
        if (kind === "remind") state.reminder = option.value;
        else state.repeat = option.value;
        expanded = null;
        sync();
      });
    }
  }

  /* ---------------- 骨架 ---------------- */
  openPopover({
    anchor: opts.anchor,
    cls: "memoria-dp memoria-due-popover memoria-dp-legacy",
    width: 304,
    gap: 6,
    build: (pop, handle) => {
      api = handle;

      // 快捷预设：只改日期，保留已选的时间 / 提醒 / 重复
      const presets = pop.createDiv({ cls: "memoria-dp-presets" });
      const addPreset = (icon: string, label: string, when: Date) => {
        const key = fmtDate(when);
        const b = presets.createEl("button", {
          cls: "memoria-dp-preset",
          attr: { type: "button", title: label },
        });
        setIcon(b.createDiv({ cls: "memoria-dp-preset-icon" }), icon);
        b.createDiv({ cls: "memoria-dp-preset-label", text: label });
        b.addEventListener("click", () => {
          state.date = key;
          monthCursor = new Date(when.getFullYear(), when.getMonth(), 1);
          expanded = null;
          sync();
        });
        presetButtons.push({ el: b, key });
      };
      const dayOffset = (days: number) =>
        new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
      /** 下个月同一天；遇到 31 号这类溢出时取目标月最后一天 */
      const nextMonthDay = () => {
        const y = today.getFullYear();
        const m = today.getMonth() + 1;
        const lastDay = new Date(y, m + 1, 0).getDate();
        return new Date(y, m, Math.min(today.getDate(), lastDay));
      };
      addPreset("sun", t("duePicker.today"), dayOffset(0));
      addPreset("sunrise", t("duePicker.tomorrow"), dayOffset(1));
      addPreset("calendar-plus", t("duePicker.week"), dayOffset(7));
      addPreset("moon", t("duePicker.nextMonth"), nextMonthDay());

      calendarHost = pop.createDiv({ cls: "memoria-dp-calendar" });
      rowsHost = pop.createDiv({ cls: "memoria-dp-legacy-rows" });

      const foot = pop.createDiv({ cls: "memoria-dp-legacy-foot" });
      const okBtn = foot.createEl("button", {
        cls: "memoria-dp-btn mod-cta",
        attr: { type: "button" },
        text: t("duePicker.ok"),
      });
      const clearBtn = foot.createEl("button", {
        cls: "memoria-dp-btn",
        attr: { type: "button" },
        text: t("duePicker.clear"),
      });
      okBtn.addEventListener("click", () => {
        if (!state.date) {
          apply(null);
          return;
        }
        apply({ ...state });
      });
      clearBtn.addEventListener("click", () => apply(null));

      sync();
    },
  });
}
