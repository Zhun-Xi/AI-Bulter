import { useEffect, useState } from "react";
import type {
  ExtraReminder,
  ReminderMethod,
  RepeatRule,
  ScheduleInput,
  ScheduleKind,
  ScheduleRecord,
  SubTaskInput,
  TriggerSpec,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { fromLocalInputValue, toLocalInputValue } from "@/shared/lib/format_datetime";
import { useScheduleStore } from "@/stores/schedule_store";
import { Button } from "@/ui/primitives/button";
import { Field, TextArea, TextInput } from "@/ui/primitives/input";
import { Alert } from "@/ui/primitives/alert";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { TriggerTimeEditor, createDefaultTrigger } from "./trigger_time_editor";
import { RepeatRuleEditor } from "./repeat_rule_editor";
import {
  ExtraReminderEditor,
  ReminderMethodPicker,
  SubtasksEditor,
  toSubtaskInputs,
} from "./extra_reminder_editor";
import {
  repeatIntervalMs,
  SCHEDULE_KIND_LABELS,
  validateRepeatForTrigger,
  validateRepeatRule,
  validateTrigger,
} from "./schedule_format";

const KINDS: ScheduleKind[] = ["todo", "reminder", "event"];

/** 绝对触发时间戳（本地日期 + 时刻）；格式不完整时返回 null。 */
function absoluteTriggerTime(trigger: TriggerSpec): number | null {
  const date_match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trigger.dateValue.trim());
  const time_match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(trigger.timeOfDay.trim());
  if (!date_match || !time_match) {
    return null;
  }
  const local_midnight = new Date(
    Number(date_match[1]),
    Number(date_match[2]) - 1,
    Number(date_match[3]),
  ).getTime();
  const offset =
    (Number(time_match[1]) * 3600 + Number(time_match[2]) * 60 + Number(time_match[3] ?? 0)) *
    1000;
  return local_midnight + offset;
}

interface EditorState {
  kind: ScheduleKind;
  title: string;
  detail: string;
  start_at: string;
  end_at: string;
  trigger: TriggerSpec;
  reminder_methods: ReminderMethod[];
  repeat_rule: RepeatRule | null;
  extra_reminder: ExtraReminder | null;
  subtasks: SubTaskInput[];
}

function createInitialState(kind: ScheduleKind): EditorState {
  return {
    kind,
    title: "",
    detail: "",
    start_at: "",
    end_at: "",
    trigger: createDefaultTrigger(),
    reminder_methods: [],
    repeat_rule: null,
    extra_reminder: null,
    subtasks: [],
  };
}

function stateFromRecord(record: ScheduleRecord): EditorState {
  return {
    kind: record.kind,
    title: record.title,
    detail: record.detail,
    start_at: record.startAt === null ? "" : toLocalInputValue(record.startAt),
    end_at: record.endAt === null ? "" : toLocalInputValue(record.endAt),
    trigger: record.trigger ?? createDefaultTrigger(),
    reminder_methods: record.reminderMethods,
    repeat_rule: record.repeatRule,
    extra_reminder: record.extraReminder,
    subtasks: toSubtaskInputs(record.subtasks),
  };
}

export interface ScheduleEditorDialogProps {
  open: boolean;
  initial: ScheduleRecord | null;
  default_kind: ScheduleKind;
  on_close: () => void;
}

/**
 * 新建 / 编辑日程。
 *
 * 三种类型的字段约束：待办是时间窗口、提醒是确定时间点、事件是明确占用的时间段。
 * 重复规则与附加提醒的校验口径与后端逐条对齐。
 */
export function ScheduleEditorDialog({
  open,
  initial,
  default_kind,
  on_close,
}: ScheduleEditorDialogProps) {
  const save = useScheduleStore((state) => state.save);
  const saveExisting = useScheduleStore((state) => state.saveExisting);
  const is_saving = useScheduleStore((state) => state.is_saving);
  const [state, setState] = useState<EditorState>(() =>
    initial ? stateFromRecord(initial) : createInitialState(default_kind),
  );
  const [pending_save_input, setPendingSaveInput] = useState<ScheduleInput | null>(null);

  useEffect(() => {
    if (open) {
      setState(initial ? stateFromRecord(initial) : createInitialState(default_kind));
    }
  }, [open, initial, default_kind]);

  const start_at = fromLocalInputValue(state.start_at);
  const end_at = fromLocalInputValue(state.end_at);

  /** 重复规则与触发时间 / 时长的相容性。 */
  const repeat_error = ((): string | null => {
    if (!state.repeat_rule) {
      return null;
    }
    const self_error = validateRepeatRule(state.repeat_rule);
    if (self_error) {
      return self_error;
    }
    if (state.kind === "reminder") {
      return validateRepeatForTrigger(state.trigger.dateKind, state.repeat_rule);
    }
    if (state.kind === "todo" && end_at === null) {
      return "待办只有设置了截止时间才支持重复";
    }
    // 与 Rust 对齐：待办与事件都要求「单次时长 ≤ 重复间隔」；待办缺省开始时间按当前时刻算。
    const span_start =
      state.kind === "todo"
        ? (start_at ?? Date.now())
        : state.kind === "event"
          ? start_at
          : null;
    if (span_start !== null && end_at !== null) {
      const duration = end_at - span_start;
      const interval = repeatIntervalMs(state.repeat_rule);
      if (duration > interval) {
        const days = Math.floor(interval / 86_400_000);
        return `日程持续时间不能超过重复间隔（${days} 天）`;
      }
    }
    return null;
  })();

  /** 附加提醒与日程边界的相容性。 */
  const extra_error = ((): string | null => {
    if (!state.extra_reminder) {
      return null;
    }
    if (state.kind === "reminder") {
      return "提醒不需要附加提醒";
    }
    if (state.kind === "todo" && end_at === null) {
      return "无截止时间的待办不能设置附加提醒";
    }
    const trigger_error = validateTrigger(state.extra_reminder.trigger);
    if (trigger_error) {
      return "请补全附加提醒的触发时间";
    }
    if (state.extra_reminder.repeatRule) {
      const self_error = validateRepeatRule(state.extra_reminder.repeatRule);
      if (self_error) {
        return self_error;
      }
      const compat = validateRepeatForTrigger(
        state.extra_reminder.trigger.dateKind,
        state.extra_reminder.repeatRule,
      );
      if (compat) {
        return compat;
      }
    }
    const boundary = state.kind === "todo" ? end_at : start_at;
    if (state.extra_reminder.trigger.dateKind === "absolute" && state.repeat_rule) {
      return "重复日程的附加提醒不支持绝对触发时间，请改用相对触发";
    }
    if (boundary !== null && state.extra_reminder.trigger.dateKind === "absolute") {
      const trigger_at = absoluteTriggerTime(state.extra_reminder.trigger);
      if (trigger_at !== null && trigger_at >= boundary) {
        return "附加提醒的触发时间不能晚于日程边界（待办截止 / 事件开始）";
      }
    }
    return null;
  })();

  const title_error = state.title.trim() ? null : "请先填写标题";
  const trigger_error =
    state.kind === "reminder" ? validateTrigger(state.trigger) : null;
  const submit_error = title_error ?? repeat_error ?? extra_error ?? trigger_error;

  async function handleSubmit(): Promise<void> {
    if (submit_error || is_saving) {
      return;
    }
    const input: ScheduleInput = {
      kind: state.kind,
      title: state.title.trim(),
      detail: state.detail,
      startAt: state.kind === "reminder" ? null : start_at,
      endAt: state.kind === "reminder" ? null : end_at,
      trigger: state.kind === "reminder" ? state.trigger : null,
      repeatRule: state.repeat_rule,
      reminderMethods: state.reminder_methods,
      subtasks: state.kind === "todo" ? state.subtasks : [],
      extraReminder: state.kind === "reminder" ? null : state.extra_reminder,
    };

    // 重复日程改了开始时间：按次勾选状态会失效，先确认。
    if (
      initial &&
      initial.repeatRule &&
      state.kind !== "reminder" &&
      start_at !== null &&
      start_at !== initial.startAt &&
      Object.keys(initial.occurrenceOverrides).length > 0
    ) {
      setPendingSaveInput(input);
      return;
    }

    await commitSave(input);
  }

  async function commitSave(input: ScheduleInput): Promise<void> {
    const result = initial ? await saveExisting(initial.id, input) : await save(input);
    if (result) {
      setPendingSaveInput(null);
      on_close();
    }
  }

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => !next && on_close()}>
      <DialogContent size="lg">
        <DialogHeader
          title={initial ? "编辑日程" : "新建日程"}
          description="待办是时间窗口、提醒是确定时间点、事件是明确占用的时间段。"
        />
        <DialogBody>
          <div className="flex flex-col gap-4">
            {/* 类型切换：编辑既有记录时不可改。 */}
            <div role="tablist" aria-label="日程类型" className="flex gap-1.5">
              {KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={state.kind === kind}
                  disabled={Boolean(initial)}
                  onClick={() =>
                    setState((previous) => ({
                      ...previous,
                      kind,
                      // 换类型后另一套字段不再适用：清掉避免提交时带上非法组合。
                      trigger: createDefaultTrigger(),
                      extra_reminder: null,
                      subtasks: [],
                    }))
                  }
                  className={cn(
                    "min-h-11 flex-1 rounded-control px-3 py-2 text-[14px] transition-colors",
                    state.kind === kind
                      ? "bg-accent text-accent-fg"
                      : "bg-hover text-fg-soft hover:text-fg",
                    initial && "cursor-not-allowed opacity-60",
                  )}
                >
                  {SCHEDULE_KIND_LABELS[kind]}
                </button>
              ))}
            </div>

            <Field label="标题">
              <TextInput
                value={state.title}
                placeholder="例如：提交周报"
                onChange={(event) =>
                  setState((previous) => ({ ...previous, title: event.target.value }))
                }
              />
            </Field>

            {state.kind === "reminder" ? (
              <Field label="触发时间">
                <TriggerTimeEditor
                  value={state.trigger}
                  on_change={(trigger) =>
                    setState((previous) => ({ ...previous, trigger }))
                  }
                />
              </Field>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <Field
                  label={
                    state.kind === "todo"
                      ? "开始时间（可选，留空则从创建时刻开始）"
                      : "开始时间"
                  }
                >
                  <input
                    type="datetime-local"
                    aria-label="开始时间"
                    value={state.start_at}
                    onChange={(event) =>
                      setState((previous) => ({ ...previous, start_at: event.target.value }))
                    }
                    className="h-10 touch:min-h-11 touch:text-[16px] w-full rounded-control border border-line-strong bg-surface px-3 text-[14px] text-fg focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft"
                  />
                </Field>
                <Field
                  label={state.kind === "todo" ? "截止时间（可选）" : "结束时间（可跨天）"}
                >
                  <input
                    type="datetime-local"
                    aria-label="结束时间"
                    value={state.end_at}
                    onChange={(event) =>
                      setState((previous) => ({ ...previous, end_at: event.target.value }))
                    }
                    className="h-10 touch:min-h-11 touch:text-[16px] w-full rounded-control border border-line-strong bg-surface px-3 text-[14px] text-fg focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft"
                  />
                </Field>
              </div>
            )}

            {state.kind === "reminder" ? (
              <Field label="提醒方式（可多选或不选）">
                <ReminderMethodPicker
                  value={state.reminder_methods}
                  on_change={(methods) =>
                    setState((previous) => ({ ...previous, reminder_methods: methods }))
                  }
                />
              </Field>
            ) : null}

            <RepeatRuleEditor
              value={state.repeat_rule}
              on_change={(repeat_rule) =>
                setState((previous) => ({ ...previous, repeat_rule }))
              }
              error={repeat_error}
            />

            {state.kind === "reminder" ? null : (
              <ExtraReminderEditor
                value={state.extra_reminder}
                on_change={(extra_reminder) =>
                  setState((previous) => ({ ...previous, extra_reminder }))
                }
                error={extra_error}
              />
            )}

            {state.kind === "todo" ? (
              <SubtasksEditor
                value={state.subtasks}
                on_change={(subtasks) =>
                  setState((previous) => ({ ...previous, subtasks }))
                }
              />
            ) : null}

            <Field label="详情">
              <TextArea
                value={state.detail}
                rows={3}
                placeholder="补充说明（可选）"
                onChange={(event) =>
                  setState((previous) => ({ ...previous, detail: event.target.value }))
                }
              />
            </Field>

            {submit_error ? (
              <p className="rounded-control bg-danger-soft px-3 py-2 text-[12.5px] leading-relaxed text-danger">
                {submit_error}（修改上方对应的重复规则或触发时间后即可保存）
              </p>
            ) : null}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={on_close}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={Boolean(submit_error) || is_saving}
            title={submit_error ?? undefined}
            onClick={() => void handleSubmit()}
          >
            {is_saving ? "保存中…" : initial ? "保存" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Alert
      open={pending_save_input !== null}
      onOpenChange={(next) => !next && !is_saving && setPendingSaveInput(null)}
      title="确认修改开始时间"
      description="修改开始时间会清空这条重复日程已完成的按次勾选状态，继续保存吗？"
      actions={[
        {
          label: "取消",
          variant: "cancel",
          disabled: is_saving,
          onClick: () => setPendingSaveInput(null),
        },
        {
          label: is_saving ? "保存中…" : "继续保存",
          variant: "default",
          disabled: is_saving,
          onClick: () => {
            if (pending_save_input) {
              void commitSave(pending_save_input);
            }
          },
        },
      ]}
    />
    </>
  );
}
