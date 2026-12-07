import { useEffect, useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { DateInput } from "@/shared/ui/date_input";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/shared/ui/dialog";
import { SelectDropdown } from "@/shared/ui/select_dropdown";
import { Switch } from "@/shared/ui/switch";
import { TextArea } from "@/shared/ui/text_area";
import { TextInput } from "@/shared/ui/text_input";
import type {
  ExtraReminder,
  ReminderMethod,
  RepeatEnd,
  RepeatRule,
  ScheduleInput,
  ScheduleKind,
  ScheduleRecord,
  SubTaskInput,
  TriggerSpec,
} from "@/types/domain";
import { useScheduleStore } from "@/stores/schedule_store";
import {
  REPEAT_UNIT_OPTIONS,
  TRIGGER_KIND_OPTIONS,
  WEEKDAY_OPTIONS,
  describe_repeat,
  describe_trigger,
  from_date_input_value,
  from_local_input_value,
  to_local_input_value,
  validate_repeat_rule,
} from "./schedule_format";

export interface ScheduleEditorDialogProps {
  open: boolean;
  /** 编辑目标；null = 新建。 */
  initial: ScheduleRecord | null;
  default_kind: ScheduleKind;
  on_close: () => void;
}

interface RepeatForm {
  enabled: boolean;
  kind: RepeatRule["kind"];
  unit: RepeatRule["unit"];
  interval: number;
  end_kind: RepeatEnd["kind"];
  count: number;
  until_date: string;
}

interface TriggerForm {
  date_kind: TriggerSpec["dateKind"];
  date_value: string;
  time_of_day: string;
}

interface ExtraForm {
  enabled: boolean;
  trigger: TriggerForm;
  methods: ReminderMethod[];
  repeat: RepeatForm;
}

const EMPTY_TRIGGER: TriggerForm = { date_kind: "absolute", date_value: "", time_of_day: "09:00" };
const NO_REPEAT: RepeatForm = {
  enabled: false,
  kind: "daily",
  unit: "day",
  interval: 1,
  end_kind: "never",
  count: 1,
  until_date: "",
};

function trigger_of(form: TriggerForm): TriggerSpec | null {
  if (form.date_kind === "absolute" && !form.date_value) {
    return null;
  }
  const time = /^\d{1,2}:\d{2}(:\d{2})?$/.test(form.time_of_day)
    ? form.time_of_day.split(":").length === 2
      ? `${form.time_of_day}:00`
      : form.time_of_day
    : "";
  if (!time) {
    return null;
  }
  return { dateKind: form.date_kind, dateValue: form.date_value, timeOfDay: time };
}

function repeat_of(form: RepeatForm): RepeatRule | null {
  if (!form.enabled) {
    return null;
  }
  const end: RepeatEnd = (() => {
    switch (form.end_kind) {
      case "count":
        return { kind: "count", count: Math.max(1, Math.floor(form.count || 1)) };
      case "until":
        return { kind: "until", date: form.until_date };
      default:
        return { kind: "never" };
    }
  })();
  if (form.kind === "custom") {
    return {
      kind: "custom",
      unit: form.unit ?? "day",
      interval: Math.max(1, Math.floor(form.interval || 1)),
      end,
    };
  }
  return { kind: form.kind, end };
}

export function ScheduleEditorDialog({
  open,
  initial,
  default_kind,
  on_close,
}: ScheduleEditorDialogProps) {
  const save = useScheduleStore((state) => state.save);
  const saveExisting = useScheduleStore((state) => state.saveExisting);
  const is_saving = useScheduleStore((state) => state.is_saving);
  const [kind, setKind] = useState<ScheduleKind>(default_kind);
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [todo_start, setTodoStart] = useState("");
  const [todo_end, setTodoEnd] = useState("");
  const [event_start, setEventStart] = useState("");
  const [event_end, setEventEnd] = useState("");
  const [trigger, setTrigger] = useState<TriggerForm>({ ...EMPTY_TRIGGER });
  const [methods, setMethods] = useState<ReminderMethod[]>([]);
  const [repeat, setRepeat] = useState<RepeatForm>({ ...NO_REPEAT });
  const [subtasks, setSubtasks] = useState<SubTaskInput[]>([]);
  const [extra, setExtra] = useState<ExtraForm>({
    enabled: false,
    trigger: { ...EMPTY_TRIGGER },
    methods: [],
    repeat: { ...NO_REPEAT },
  });
  const [error, setError] = useState<string | null>(null);

  // 打开时按 initial 装配表单。
  useEffect(() => {
    if (!open) {
      return;
    }
    setError(null);
    const record = initial;
    const next_kind = record?.kind ?? default_kind;
    setKind(next_kind);
    setTitle(record?.title ?? "");
    setDetail(record?.detail ?? "");
    setTodoStart(record?.startAt ? to_local_input_value(record.startAt) : "");
    setTodoEnd(record?.endAt ? to_local_input_value(record.endAt) : "");
    setEventStart(record?.startAt ? to_local_input_value(record.startAt) : "");
    setEventEnd(record?.endAt ? to_local_input_value(record.endAt) : "");
    setTrigger(record?.trigger ? trigger_to_form(record.trigger) : { ...EMPTY_TRIGGER });
    setMethods(record?.reminderMethods ?? []);
    setRepeat(record?.repeatRule ? repeat_to_form(record.repeatRule) : { ...NO_REPEAT });
    setSubtasks(
      (record?.subtasks ?? []).map((subtask) => ({
        id: subtask.id,
        title: subtask.title,
        note: subtask.note,
        // 带上完成状态：整体更新会覆盖整列，丢了就会被重置为未完成。
        done: subtask.done,
      })),
    );
    setExtra(
      record?.extraReminder
        ? {
            enabled: true,
            trigger: trigger_to_form(record.extraReminder.trigger),
            methods: record.extraReminder.methods,
            repeat: record.extraReminder.repeatRule
              ? repeat_to_form(record.extraReminder.repeatRule)
              : { ...NO_REPEAT },
          }
        : {
            enabled: false,
            trigger: { ...EMPTY_TRIGGER },
            methods: [],
            repeat: { ...NO_REPEAT },
          },
    );
  }, [open, initial, default_kind]);

  const start_at = kind === "event" ? from_local_input_value(event_start) : from_local_input_value(todo_start);
  const end_at = kind === "event" ? from_local_input_value(event_end) : from_local_input_value(todo_end);

  const repeat_error = useMemo(() => {
    if (!repeat.enabled) {
      return null;
    }
    const rule = repeat_of(repeat);
    if (!rule) {
      return null;
    }
    const effective_trigger = kind === "reminder" ? trigger_of(trigger) : null;
    return validate_repeat_rule(rule, kind, start_at, end_at, effective_trigger);
  }, [repeat, kind, start_at, end_at, trigger]);

  const extra_error = useMemo(() => {
    if (!extra.enabled) {
      return null;
    }
    if (kind === "reminder") {
      return "提醒不需要附加提醒";
    }
    if (kind === "todo" && end_at === null) {
      return "无截止时间的待办不能设置附加提醒";
    }
    const spec = trigger_of(extra.trigger);
    if (!spec) {
      return "请补全附加提醒的触发时间";
    }
    if (spec.dateKind === "absolute") {
      if (repeat.enabled) {
        return "重复日程的附加提醒不支持绝对触发时间，请改用相对触发";
      }
      const instant = from_date_input_value(spec.dateValue);
      const time_parts = spec.timeOfDay.split(":").map(Number);
      if (instant !== null) {
        const trigger_at =
          instant + (time_parts[0] ?? 0) * 3_600_000 + (time_parts[1] ?? 0) * 60_000;
        const boundary = kind === "todo" ? end_at : start_at;
        if (boundary !== null && trigger_at >= boundary) {
          return "附加提醒不能晚于日程边界（待办截止 / 事件开始）";
        }
      }
    }
    if (extra.repeat.enabled) {
      const rule = repeat_of(extra.repeat);
      if (rule) {
        return validate_repeat_rule(rule, "reminder", null, null, spec);
      }
    }
    return null;
  }, [extra, kind, start_at, end_at, repeat.enabled]);

  const can_submit = title.trim() !== "" && !repeat_error && !extra_error && !is_saving;

  const submit = async (): Promise<void> => {
    if (!can_submit) {
      return;
    }
    const spec = kind === "reminder" ? trigger_of(trigger) : null;
    if (kind === "reminder" && !spec) {
      setError("请补全提醒的触发时间");
      return;
    }
    const input: ScheduleInput = {
      kind,
      title: title.trim(),
      // 可选文本一律传空串而非 null：后端 DTO 是 String，
      // 显式 null 会让反序列化失败（invalid type: null, expected a string）。
      detail: detail.trim(),
      startAt: kind === "reminder" ? null : start_at,
      endAt: kind === "reminder" ? null : end_at,
      trigger: spec,
      repeatRule: repeat.enabled ? repeat_of(repeat) : null,
      reminderMethods: kind === "reminder" ? methods : [],
      subtasks: subtasks.filter((subtask) => subtask.title.trim() !== ""),
      extraReminder: extra.enabled ? build_extra(extra) : null,
    };
    // 已经存在的重复待办改了起点：按次完成状态会被后端清空（实例 key 是绝对开始毫秒）。
    // 保存前明确告知，避免用户以为进度还能留着。
    if (
      initial &&
      initial.repeatRule &&
      (initial.kind === "todo" || initial.kind === "event") &&
      initial.startAt !== (input.startAt ?? null) &&
      Object.keys(initial.occurrenceOverrides ?? {}).length > 0
    ) {
      const confirmed = window.confirm(
        "修改开始时间会清空这条重复日程已完成的按次勾选状态，继续保存吗？",
      );
      if (!confirmed) {
        return;
      }
    }
    if (input.extraReminder === null && extra.enabled) {
      setError("请补全附加提醒的触发时间");
      return;
    }
    const outcome = initial
      ? await saveExisting(initial.id, input)
      : await save(input);
    if (outcome) {
      on_close();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? on_close() : undefined)}>
      <DialogContent size="lg">
        <DialogHeader
          title={initial ? "编辑日程" : "新建日程"}
          description="待办是时间窗口、提醒是确定时间点、事件是明确占用的时间段。"
        />
        <DialogBody>
          <div className="flex gap-2">
            {(["todo", "reminder", "event"] as ScheduleKind[]).map((value) => (
              <button
                key={value}
                type="button"
                disabled={Boolean(initial)}
                onClick={() => {
                  setKind(value);
                  // 切换类型时清掉上一类型留下的错误，避免红字跨 tab 残留。
                  setError(null);
                }}
                className={cn(
                  "flex-1 rounded-control border px-3 py-2 text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-60",
                  "touch:min-h-11",
                  kind === value
                    ? "border-line-strong bg-canvas font-medium text-fg"
                    : "border-line bg-bg text-muted hover:border-line-strong hover:text-fg",
                )}
              >
                {value === "todo" ? "待办" : value === "reminder" ? "提醒" : "事件"}
              </button>
            ))}
          </div>

          <Field label="标题">
            <TextInput
              value={title}
              placeholder="例如：提交周报"
              onChange={(event) => setTitle(event.target.value)}
            />
          </Field>

          {kind === "todo" ? (
            // 手机上原生日期时间控件较宽，两个字段上下排。
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Field label="开始时间（可选，留空则从创建时刻开始）">
                <DateInput
                  type="datetime-local"
                  value={todo_start}
                  onChange={(event) => setTodoStart(event.target.value)}
                />
              </Field>
              <Field label="截止时间（可选）">
                <DateInput
                  type="datetime-local"
                  value={todo_end}
                  onChange={(event) => setTodoEnd(event.target.value)}
                />
              </Field>
            </div>
          ) : null}

          {kind === "event" ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Field label="开始时间">
                <DateInput
                  type="datetime-local"
                  value={event_start}
                  onChange={(event) => setEventStart(event.target.value)}
                />
              </Field>
              <Field label="结束时间（可跨天）">
                <DateInput
                  type="datetime-local"
                  value={event_end}
                  onChange={(event) => setEventEnd(event.target.value)}
                />
              </Field>
            </div>
          ) : null}

          {kind === "reminder" ? (
            <>
              <TriggerTimeEditor
                value={trigger}
                on_change={setTrigger}
                error={trigger_of(trigger) === null ? "请补全触发时间" : null}
              />
              <Field label="提醒方式（可多选或不选）">
                <div className="flex flex-wrap gap-x-4">
                  {(["alarm", "popup"] as ReminderMethod[]).map((method) => (
                    <label
                      key={method}
                      className="flex items-center gap-1.5 text-[12.5px] text-fg touch:min-h-11"
                    >
                      <input
                        type="checkbox"
                        checked={methods.includes(method)}
                        onChange={(event) => {
                          setMethods((previous) =>
                            event.target.checked
                              ? [...previous, method]
                              : previous.filter((item) => item !== method),
                          );
                        }}
                      />
                      {method === "alarm" ? "闹钟" : "弹窗"}
                    </label>
                  ))}
                </div>
              </Field>
            </>
          ) : null}

          <RepeatRuleEditor
            value={repeat}
            on_change={setRepeat}
            error={repeat_error}
            hint={
              kind === "todo" && !todo_end
                ? "待办只有设置了截止时间才支持重复"
                : kind === "reminder"
                  ? `当前触发：${describe_trigger(trigger_of(trigger))}`
                  : null
            }
          />

          {kind !== "reminder" ? (
            <ExtraReminderEditor value={extra} on_change={setExtra} error={extra_error} />
          ) : null}

          {kind === "todo" ? (
            <SubtasksEditor value={subtasks} on_change={setSubtasks} />
          ) : null}

          <Field label="详情">
            <TextArea
              rows={3}
              value={detail}
              placeholder="补充说明（可选）"
              onChange={(event) => setDetail(event.target.value)}
            />
          </Field>

          {error ? <p className="text-[12px] text-danger">{error}</p> : null}
          {/*
            D-14：按钮变灰时必须说明「为什么」以及「怎么改」。
            校验文案本身已在对应控件下方常驻，这里再给一条汇总提示，
            避免用户只看到禁用态却不知道去哪里改。
          */}
          {!can_submit && (repeat_error || extra_error) ? (
            <p className="rounded-control border border-danger/30 bg-danger/5 px-2.5 py-2 text-[11.5px] text-danger">
              {repeat_error ?? extra_error}
              <span className="ml-1 text-danger/80">
                （修改上方对应的重复规则或触发时间后即可保存）
              </span>
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={on_close}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={!can_submit}
            title={
              can_submit
                ? initial
                  ? "保存"
                  : "创建"
                : (repeat_error ?? extra_error ?? (title.trim() === "" ? "请先填写标题" : undefined))
            }
            onClick={() => void submit()}
          >
            {initial ? "保存" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function build_extra(extra: ExtraForm): ExtraReminder | null {
  const spec = trigger_of(extra.trigger);
  if (!spec) {
    return null;
  }
  return {
    trigger: spec,
    methods: extra.methods,
    repeatRule: extra.repeat.enabled ? repeat_of(extra.repeat) : null,
  };
}

function trigger_to_form(spec: TriggerSpec): TriggerForm {
  return {
    date_kind: spec.dateKind,
    date_value: spec.dateValue,
    time_of_day: spec.timeOfDay.split(":").slice(0, 2).join(":"),
  };
}

function repeat_to_form(rule: RepeatRule): RepeatForm {
  return {
    enabled: true,
    kind: rule.kind,
    unit: rule.unit ?? "day",
    interval: rule.interval ?? 1,
    end_kind: rule.end.kind,
    count: rule.end.kind === "count" ? rule.end.count : 1,
    until_date: rule.end.kind === "until" ? rule.end.date : "",
  };
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-[12px] text-muted">{label}</span>
      {children}
    </label>
  );
}

function TriggerTimeEditor({
  value,
  on_change,
  error,
}: {
  value: TriggerForm;
  on_change: (next: TriggerForm) => void;
  error: string | null;
}) {
  return (
    <div className="rounded-control border border-line p-3">
      <p className="mb-2 text-[12px] text-muted">触发时间</p>
      {/*
       * 桌面：一行自动换行；手机：各控件独占一行铺满——
       * 原生日期/时间控件挤在半行里既点不准也看不全。
       */}
      <div className="flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch">
        <div className="w-36 max-md:w-full">
          <SelectDropdown
            aria_label="触发日期段"
            value={value.date_kind}
            options={TRIGGER_KIND_OPTIONS}
            onChange={(next) => {
              on_change({
                ...value,
                date_kind: next as TriggerForm["date_kind"],
                date_value: next === "every_day" ? "" : value.date_value,
              });
            }}
          />
        </div>
        {value.date_kind === "absolute" ? (
          <DateInput
            type="date"
            value={value.date_value}
            onChange={(event) => on_change({ ...value, date_value: event.target.value })}
            className="w-auto max-md:w-full"
          />
        ) : null}
        {value.date_kind === "weekday" ? (
          // 多选：一条规则可同时指定多个星期几（每周一三五）。
          // 触控环境 chip 本身做到 44px：热区外扩会和相邻 chip 重叠，不如直接放大；
          // 手机上排成 4+3 两行，比挤成一行再掉队一个整齐。
          <div
            className="flex flex-wrap gap-1 max-md:grid max-md:grid-cols-4"
            role="group"
            aria-label="周几（可多选）"
          >
            {WEEKDAY_OPTIONS.map((option) => {
              const selected = value.date_value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean)
                .includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    const current = value.date_value
                      .split(",")
                      .map((item) => item.trim())
                      .filter(Boolean);
                    const next = selected
                      ? current.filter((item) => item !== option.value)
                      : [...current, option.value];
                    if (next.length === 0) {
                      return;
                    }
                    next.sort((left, right) => Number(left) - Number(right));
                    on_change({ ...value, date_value: next.join(",") });
                  }}
                  className={cn(
                    "rounded-full border px-2.5 text-[12px] leading-7 transition-colors",
                    "touch:min-h-11",
                    selected
                      ? "border-line-strong bg-canvas font-medium text-fg"
                      : "border-line bg-bg text-muted hover:border-line-strong hover:text-fg",
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        ) : null}
        {value.date_kind === "day_of_month" ? (
          <TextInput
            type="number"
            min={1}
            max={31}
            value={value.date_value}
            placeholder="几号"
            onChange={(event) => on_change({ ...value, date_value: event.target.value })}
            className="w-24 max-md:w-full"
          />
        ) : null}
        {value.date_kind === "month_day" ? (
          <DateInput
            type="date"
            value={`2000-${value.date_value || "-01-01"}`}
            onChange={(event) => {
              const raw = event.target.value;
              on_change({ ...value, date_value: raw.slice(5) });
            }}
            className="w-auto max-md:w-full"
          />
        ) : null}
        <DateInput
          type="time"
          value={value.time_of_day}
          onChange={(event) => on_change({ ...value, time_of_day: event.target.value })}
          className="w-auto max-md:w-full"
        />
      </div>
      {error ? <p className="mt-2 text-[12px] text-danger">{error}</p> : null}
    </div>
  );
}

function RepeatRuleEditor({
  value,
  on_change,
  error,
  hint,
}: {
  value: RepeatForm;
  on_change: (next: RepeatForm) => void;
  error: string | null;
  hint: string | null;
}) {
  return (
    <div className="rounded-control border border-line p-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-[12px] text-muted">重复</p>
          <p className="text-[11px] text-muted/80">
            {value.enabled && !error ? describe_repeat(repeat_of(value)) : (hint ?? "单次执行")}
          </p>
        </div>
        <Switch
          checked={value.enabled}
          onCheckedChange={(checked) => on_change({ ...value, enabled: checked })}
          aria-label="启用重复"
        />
      </div>
      {value.enabled ? (
        // 「每隔 n 单位」「结束 + 条件」各自绑成一组：换行时不会被拆散，手机上组内仍保持同一行。
        <div className="mt-3 flex flex-wrap items-center gap-2 max-md:flex-col max-md:items-stretch">
          <div className="w-32 max-md:w-full">
            <SelectDropdown
              aria_label="重复类型"
              value={value.kind}
              options={[
                { value: "daily", label: "每天" },
                { value: "weekly", label: "每周" },
                { value: "monthly", label: "每月" },
                { value: "custom", label: "自定义间隔" },
              ]}
              onChange={(next) => on_change({ ...value, kind: next as RepeatForm["kind"] })}
            />
          </div>
          {value.kind === "custom" ? (
            <div className="flex items-center gap-2">
              <span className="text-[12px] text-muted">每隔</span>
              <TextInput
                type="number"
                min={1}
                value={String(value.interval)}
                onChange={(event) =>
                  on_change({ ...value, interval: Math.max(1, Number(event.target.value) || 1) })
                }
                className="w-16"
              />
              <div className="w-20">
                <SelectDropdown
                  aria_label="间隔单位"
                  value={value.unit ?? "day"}
                  options={REPEAT_UNIT_OPTIONS}
                  onChange={(next) =>
                    on_change({ ...value, unit: next as RepeatForm["unit"] })
                  }
                />
              </div>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 max-md:flex-1">
            <span className="text-[12px] text-muted">结束：</span>
            <div className="w-28 max-md:min-w-0 max-md:flex-1">
              <SelectDropdown
                aria_label="结束条件"
                value={value.end_kind}
                options={[
                  { value: "never", label: "永不" },
                  { value: "count", label: "按次数" },
                  { value: "until", label: "截止日期" },
                ]}
                onChange={(next) =>
                  on_change({ ...value, end_kind: next as RepeatForm["end_kind"] })
                }
              />
            </div>
            {value.end_kind === "count" ? (
              <TextInput
                type="number"
                min={1}
                value={String(value.count)}
                onChange={(event) =>
                  on_change({ ...value, count: Math.max(1, Number(event.target.value) || 1) })
                }
                className="w-20"
                aria-label="重复次数"
              />
            ) : null}
            {value.end_kind === "until" ? (
              <DateInput
                type="date"
                value={value.until_date}
                onChange={(event) => on_change({ ...value, until_date: event.target.value })}
                className="w-auto"
              />
            ) : null}
          </div>
        </div>
      ) : null}
      {error ? <p className="mt-2 text-[12px] text-danger">{error}</p> : null}
    </div>
  );
}

function ExtraReminderEditor({
  value,
  on_change,
  error,
}: {
  value: ExtraForm;
  on_change: (next: ExtraForm) => void;
  error: string | null;
}) {
  return (
    <div className="rounded-control border border-line p-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-[12px] text-muted">附加提醒</p>
          <p className="text-[11px] text-muted/80">在日程边界之前提醒（待办=截止前，事件=开始前）</p>
        </div>
        <Switch
          checked={value.enabled}
          onCheckedChange={(checked) => on_change({ ...value, enabled: checked })}
          aria-label="启用附加提醒"
        />
      </div>
      {value.enabled ? (
        <div className="mt-3 flex flex-col gap-3">
          <TriggerTimeEditor
            value={value.trigger}
            on_change={(next) => on_change({ ...value, trigger: next })}
            error={null}
          />
          <RepeatRuleEditor
            value={value.repeat}
            on_change={(next) => on_change({ ...value, repeat: next })}
            error={null}
            hint="单次提醒；重复提醒以日程边界硬截止"
          />
        </div>
      ) : null}
      {error ? <p className="mt-2 text-[12px] text-danger">{error}</p> : null}
    </div>
  );
}

function SubtasksEditor({
  value,
  on_change,
}: {
  value: SubTaskInput[];
  on_change: (next: SubTaskInput[]) => void;
}) {
  return (
    <div className="rounded-control border border-line p-3">
      <p className="mb-2 text-[12px] text-muted">子任务</p>
      <div className="flex flex-col gap-2">
        {value.map((subtask, index) => (
          // 手机上「标题 / 备注」上下排：备注不能像以前那样直接丢掉。
          <div key={subtask.id ?? index} className="flex items-center gap-2 max-md:flex-wrap">
            <TextInput
              value={subtask.title}
              placeholder="子任务标题"
              onChange={(event) => {
                const next = [...value];
                next[index] = { ...subtask, title: event.target.value };
                on_change(next);
              }}
              className="flex-1 max-md:w-full max-md:flex-none"
            />
            <TextInput
              value={subtask.note ?? ""}
              placeholder="备注（可选）"
              onChange={(event) => {
                const next = [...value];
                next[index] = { ...subtask, note: event.target.value };
                on_change(next);
              }}
              className="w-40 max-md:w-auto max-md:flex-1 max-md:basis-0"
            />
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              aria-label="删除子任务"
              onClick={() => on_change(value.filter((_, item_index) => item_index !== index))}
            >
              <Trash2 size={14} />
            </Button>
          </div>
        ))}
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => on_change([...value, { title: "", note: "" }])}
        >
          <Plus size={14} />
          添加子任务
        </Button>
      </div>
    </div>
  );
}
