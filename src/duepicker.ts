// ================= 到期时间选择器（Memoria+） =================
// 面板结构固定，不做"展开一项把下面全推下去"的下拉：
//   快捷预设 → 舞台（日期 | 时间 分段切换）→ 当前值摘要 → 提醒 / 重复 chip → 底部按钮
// 只负责「选」，写入文本由调用方处理：
//   📅 2026-12-08 ⏰ 09:00 🔔 提前1天 🔁 每周

import { setIcon } from "obsidian";
import { t } from "./i18n";
import { formatDueDay } from "./tasks";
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

/** 常用时间：点一下就到，不用在 48 格里翻 */
const QUICK_TIMES = ["09:00", "12:00", "15:00", "18:00", "21:00"];

/** 提醒：value 写进文件（中文保持可读），label 是 chip 上的短文案 */
const REMIND_OPTIONS = () => [
  { value: "准时", label: t("duePicker.chip.onTime") },
  { value: "提前5分钟", label: t("duePicker.chip.m5") },
  { value: "提前15分钟", label: t("duePicker.chip.m15") },
  { value: "提前30分钟", label: t("duePicker.chip.m30") },
  { value: "提前1小时", label: t("duePicker.chip.h1") },
  { value: "提前1天", label: t("duePicker.chip.d1") },
  { value: "提前3天", label: t("duePicker.chip.d3") },
];

/** 重复：value 写进文件 */
const REPEAT_OPTIONS = () => [
  { value: "每天", label: t("duePicker.repeat.daily") },
  { value: "每周", label: t("duePicker.repeat.weekly") },
  { value: "每月", label: t("duePicker.repeat.monthly") },
  { value: "每年", label: t("duePicker.repeat.yearly") },
  { value: "每周工作日", label: t("duePicker.chip.weekday") },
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
    // 打开面板默认选中今天（与主流待办 App 一致），用户不用先手动点今天
    date: opts.initial.date ?? todayKey,
    time: opts.initial.time,
    reminder: opts.initial.reminder,
    repeat: opts.initial.repeat,
  };

  let stage: "date" | "time" = "date";
  let monthCursor = state.date
    ? parseDate(state.date)
    : new Date(today.getFullYear(), today.getMonth(), 1);
  monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth(), 1);

  // 骨架元素引用：build 里创建，sync 里更新
  let api: PopoverApi | null = null;
  let dateNav!: HTMLElement;
  let monthLabel!: HTMLElement;
  let timeEdit!: HTMLElement;
  let timeInput!: HTMLInputElement;
  let segDate!: HTMLButtonElement;
  let segTime!: HTMLButtonElement;
  let stageBody!: HTMLElement;
  let summary!: HTMLElement;
  let optRows!: HTMLElement;
  const presetButtons: Array<{ el: HTMLElement; key: string }> = [];

  const sync = () => {
    renderStage();
    renderSummary();
    renderOptionRows();
    for (const p of presetButtons) p.el.toggleClass("is-active", p.key === state.date);
    api?.reposition();
  };

  const apply = (value: DueValue | null) => {
    api?.close();
    opts.onApply(value);
  };

  const clearAll = () => {
    // 没了日期，时间 / 提醒 / 重复也失去意义，一起清掉
    state.date = null;
    state.time = null;
    state.reminder = null;
    state.repeat = null;
  };

  /* ---------------- 舞台 ---------------- */
  function renderStage(): void {
    const isDate = stage === "date";
    dateNav.toggleClass("memoria-hidden", !isDate);
    timeEdit.toggleClass("memoria-hidden", isDate);
    segDate.toggleClass("is-active", isDate);
    segTime.toggleClass("is-active", !isDate);
    segDate.setAttribute("aria-pressed", String(isDate));
    segTime.setAttribute("aria-pressed", String(!isDate));

    const focused = activeDocument.activeElement;
    if (focused !== timeInput) timeInput.value = state.time ?? "";

    stageBody.empty();
    if (isDate) renderCalendar(stageBody);
    else renderTimeGrid(stageBody);
  }

  function renderCalendar(parent: HTMLElement): void {
    monthLabel.setText(
      t("duePicker.monthLabel", {
        year: String(monthCursor.getFullYear()),
        month: String(monthCursor.getMonth() + 1),
      })
    );
    const weekHead = parent.createDiv({ cls: "memoria-dp-week" });
    for (const w of WEEK_LABELS())
      weekHead.createDiv({ cls: "memoria-dp-wday", text: w });

    const grid = parent.createDiv({ cls: "memoria-dp-grid" });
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

  function renderTimeGrid(parent: HTMLElement): void {
    const quick = parent.createDiv({ cls: "memoria-dp-quick" });
    const quickItems = [
      { label: t("duePicker.now"), value: fmtTime(new Date()) },
      ...QUICK_TIMES.map((v) => ({ label: v, value: v })),
    ];
    for (const item of quickItems) {
      const chip = quick.createEl("button", {
        cls: "memoria-dp-chip",
        attr: { type: "button" },
        text: item.label,
      });
      chip.toggleClass("is-active", state.time === item.value);
      chip.addEventListener("click", () => {
        state.time = item.value;
        sync();
      });
    }

    const grid = parent.createDiv({ cls: "memoria-dp-timegrid" });
    for (const slot of timeSlots()) {
      const cell = grid.createEl("button", {
        cls: "memoria-dp-timecell",
        attr: { type: "button" },
        text: slot,
      });
      cell.toggleClass("is-sel", state.time === slot);
      cell.addEventListener("click", () => {
        state.time = slot;
        sync();
      });
    }
  }

  /* ---------------- 当前值摘要 ---------------- */
  function renderSummary(): void {
    summary.empty();
    const addChip = (
      icon: string,
      label: string,
      clearTitle: string,
      onOpen: (() => void) | null,
      onClear: () => void
    ) => {
      const chip = summary.createDiv({ cls: "memoria-dp-sumchip" });
      const main = chip.createEl("button", {
        cls: "memoria-dp-sumchip-main",
        attr: { type: "button" },
      });
      setIcon(main.createSpan({ cls: "memoria-dp-sumchip-icon" }), icon);
      main.createSpan({ text: label });
      if (onOpen) main.addEventListener("click", onOpen);
      const x = chip.createEl("button", {
        cls: "memoria-dp-sumchip-x",
        attr: { type: "button", "aria-label": clearTitle, title: clearTitle },
        text: "×",
      });
      x.addEventListener("click", onClear);
    };

    if (state.date) {
      addChip(
        "calendar",
        formatDueDay(state.date, today),
        t("duePicker.clearDate"),
        () => {
          stage = "date";
          sync();
        },
        () => {
          clearAll();
          sync();
        }
      );
      if (state.time) {
        addChip(
          "clock",
          state.time,
          t("duePicker.clearTime"),
          () => {
            stage = "time";
            sync();
          },
          () => {
            state.time = null;
            sync();
          }
        );
      } else {
        const allDay = summary.createDiv({ cls: "memoria-dp-sumchip is-muted" });
        setIcon(allDay.createSpan({ cls: "memoria-dp-sumchip-icon" }), "sun");
        allDay.createSpan({ text: t("duePicker.allDayShort") });
      }
    }
    if (state.reminder) {
      addChip(
        "bell",
        labelOf(REMIND_OPTIONS(), state.reminder),
        t("duePicker.clearRemind"),
        null,
        () => {
          state.reminder = null;
          sync();
        }
      );
    }
    if (state.repeat) {
      addChip(
        "repeat",
        labelOf(REPEAT_OPTIONS(), state.repeat),
        t("duePicker.clearRepeat"),
        null,
        () => {
          state.repeat = null;
          sync();
        }
      );
    }
    if (!state.date && !state.time && !state.reminder && !state.repeat) {
      summary.createDiv({ cls: "memoria-dp-summary-empty", text: t("duePicker.none") });
    }
  }

  /* ---------------- 提醒 / 重复：chip 一键选，再点一次取消 ---------------- */
  function renderOptionRows(): void {
    optRows.empty();
    const buildRow = (
      icon: string,
      label: string,
      options: Array<{ value: string; label: string }>,
      get: () => string | null,
      set: (v: string | null) => void
    ) => {
      const row = optRows.createDiv({ cls: "memoria-dp-optrow" });
      const head = row.createDiv({ cls: "memoria-dp-optrow-head" });
      setIcon(head.createSpan({ cls: "memoria-dp-optrow-icon" }), icon);
      head.createSpan({ cls: "memoria-dp-optrow-label", text: label });
      const chips = row.createDiv({ cls: "memoria-dp-chips" });
      for (const opt of options) {
        const active = get() === opt.value;
        const chip = chips.createEl("button", {
          cls: "memoria-dp-chip",
          attr: { type: "button", "aria-pressed": String(active) },
          text: opt.label,
        });
        chip.toggleClass("is-active", active);
        chip.addEventListener("click", () => {
          set(active ? null : opt.value);
          sync();
        });
      }
    };
    buildRow(
      "bell",
      t("duePicker.remind"),
      REMIND_OPTIONS(),
      () => state.reminder,
      (v) => {
        state.reminder = v;
      }
    );
    buildRow(
      "repeat",
      t("duePicker.repeat"),
      REPEAT_OPTIONS(),
      () => state.repeat,
      (v) => {
        state.repeat = v;
      }
    );
  }

  /* ---------------- 骨架 ---------------- */
  openPopover({
    anchor: opts.anchor,
    cls: "memoria-dp memoria-due-popover",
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
          stage = "date";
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

      // 舞台：日期 / 时间 二选一
      const stageEl = pop.createDiv({ cls: "memoria-dp-stage" });
      const head = stageEl.createDiv({ cls: "memoria-dp-stage-head" });
      const headMain = head.createDiv({ cls: "memoria-dp-head-main" });

      dateNav = headMain.createDiv({ cls: "memoria-dp-cal-head" });
      const prevBtn = dateNav.createEl("button", {
        cls: "memoria-dp-nav",
        attr: { type: "button", "aria-label": "上个月" },
      });
      setIcon(prevBtn, "chevron-left");
      monthLabel = dateNav.createDiv({ cls: "memoria-dp-month" });
      const nextBtn = dateNav.createEl("button", {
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

      timeEdit = headMain.createDiv({ cls: "memoria-dp-time-edit" });
      setIcon(timeEdit.createDiv({ cls: "memoria-dp-time-edit-icon" }), "clock");
      timeInput = timeEdit.createEl("input", {
        cls: "memoria-dp-input",
        type: "text",
        attr: {
          inputmode: "numeric",
          placeholder: "HH:mm",
          "aria-label": t("duePicker.timeRow"),
        },
      });
      timeInput.addEventListener("input", () => {
        // 边打边认：即使不按回车直接点「确认」也能带上刚输入的时间
        const normalized = normalizeTime(timeInput.value);
        if (normalized) state.time = normalized;
      });
      timeInput.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        state.time = normalizeTime(timeInput.value) ?? state.time;
        timeInput.blur();
        sync();
      });
      timeInput.addEventListener("blur", () => {
        // 只回写输入框，不重渲染：否则紧接着的那次点击会打在已被移除的元素上
        state.time = normalizeTime(timeInput.value) ?? state.time;
        timeInput.value = state.time ?? "";
      });

      const seg = head.createDiv({ cls: "memoria-dp-seg" });
      segDate = seg.createEl("button", {
        cls: "memoria-dp-seg-btn",
        attr: { type: "button" },
        text: t("duePicker.tabDate"),
      });
      segTime = seg.createEl("button", {
        cls: "memoria-dp-seg-btn",
        attr: { type: "button" },
        text: t("duePicker.tabTime"),
      });
      segDate.addEventListener("click", () => {
        stage = "date";
        sync();
      });
      segTime.addEventListener("click", () => {
        stage = "time";
        sync();
      });

      stageBody = stageEl.createDiv({ cls: "memoria-dp-stage-body" });

      summary = pop.createDiv({ cls: "memoria-dp-summary" });
      optRows = pop.createDiv({ cls: "memoria-dp-optrows" });

      const foot = pop.createDiv({ cls: "memoria-dp-foot" });
      const clearBtn = foot.createEl("button", {
        cls: "memoria-dp-btn",
        attr: { type: "button" },
        text: t("duePicker.clear"),
      });
      const okBtn = foot.createEl("button", {
        cls: "memoria-dp-btn mod-cta",
        attr: { type: "button" },
        text: t("duePicker.ok"),
      });
      clearBtn.addEventListener("click", () => apply(null));
      okBtn.addEventListener("click", () => {
        if (!state.date) {
          apply(null);
          return;
        }
        apply({ ...state });
      });

      sync();
    },
  });
}
