import { Bell, Plus, Trash2 } from "lucide-react";
import type { ExtraReminder, ReminderMethod, SubTask, SubTaskInput } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/ui/primitives/button";
import { TextInput } from "@/ui/primitives/input";
import { Switch } from "@/ui/primitives/switch";
import { TriggerTimeEditor, createDefaultTrigger } from "./trigger_time_editor";
import { RepeatRuleEditor } from "./repeat_rule_editor";
import { REMINDER_METHOD_LABELS } from "./schedule_format";

export interface ExtraReminderEditorProps {
  value: ExtraReminder | null;
  on_change: (next: ExtraReminder | null) => void;
  error?: string | null;
}

/** 附加提醒：在日程边界之前再提醒一次（待办=截止前，事件=开始前）。 */
export function ExtraReminderEditor({ value, on_change, error }: ExtraReminderEditorProps) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-[14px] text-fg">
            <Bell size={13} className="text-[#a86a1c]" />
            附加提醒
          </p>
          <p className="mt-0.5 text-[12.5px] leading-snug text-muted">
            在日程边界之前提醒（待办=截止前，事件=开始前）
          </p>
        </div>
        <Switch
          aria_label="启用附加提醒"
          checked={value !== null}
          onCheckedChange={(checked) =>
            on_change(
              checked ? { trigger: createDefaultTrigger(), methods: [], repeatRule: null } : null,
            )
          }
        />
      </div>

      {value ? (
        <div className="flex flex-col gap-2 rounded-control bg-hover p-3">
          <TriggerTimeEditor
            value={value.trigger}
            on_change={(trigger) => on_change({ ...value, trigger })}
          />
          <div className="flex flex-col gap-1.5">
            <p className="text-[13px] text-fg-soft">提醒方式（可多选或不选）</p>
            <ReminderMethodPicker
              value={value.methods ?? []}
              on_change={(methods) => on_change({ ...value, methods })}
            />
          </div>
          <RepeatRuleEditor
            title="附加提醒的重复"
            hint="单次提醒；重复提醒以日程边界硬截止"
            value={value.repeatRule}
            on_change={(repeatRule) => on_change({ ...value, repeatRule: repeatRule ?? null })}
          />
        </div>
      ) : null}

      {error ? <p className="text-[12px] text-danger">{error}</p> : null}
    </div>
  );
}

/** 提醒方式多选：闹钟 / 弹窗，可都不选。 */
export function ReminderMethodPicker({
  value,
  on_change,
}: {
  value: ReminderMethod[];
  on_change: (next: ReminderMethod[]) => void;
}) {
  const methods: ReminderMethod[] = ["alarm", "popup"];
  return (
    <div role="group" aria-label="提醒方式（可多选或不选）" className="flex flex-wrap gap-2">
      {methods.map((method) => {
        const is_checked = value.includes(method);
        return (
          <button
            key={method}
            type="button"
            role="checkbox"
            aria-checked={is_checked}
            onClick={() =>
              on_change(
                is_checked ? value.filter((item) => item !== method) : [...value, method],
              )
            }
            className={cn(
              "touch:min-h-11 rounded-pill px-3.5 py-1.5 text-[13px] transition-colors",
              is_checked
                ? "bg-accent text-accent-fg"
                : "bg-surface text-fg-soft hover:text-fg",
            )}
          >
            {REMINDER_METHOD_LABELS[method]}
          </button>
        );
      })}
    </div>
  );
}

export interface SubtasksEditorProps {
  value: SubTaskInput[];
  on_change: (next: SubTaskInput[]) => void;
}

/** 子任务列表：标题 + 备注；已存在的子任务保留完成状态。 */
export function SubtasksEditor({ value, on_change }: SubtasksEditorProps) {
  // 直接以父级 value 为唯一数据源，编辑对象/类型切换时不会残留旧草稿。
  const update = (next: SubTaskInput[]): void => on_change(next);

  return (
    <div className="flex flex-col gap-2">
      <p className="text-[14px] text-fg">子任务</p>
      {value.map((subtask, index) => (
        <div key={subtask.id ?? `new-${index}`} className="flex flex-wrap gap-2">
          <TextInput
            className="min-w-0 flex-1"
            placeholder="子任务标题"
            value={subtask.title}
            onChange={(event) => {
              const next = [...value];
              next[index] = { ...subtask, title: event.target.value };
              update(next);
            }}
          />
          <TextInput
            className="min-w-0 flex-1"
            placeholder="备注（可选）"
            value={subtask.note ?? ""}
            onChange={(event) => {
              const next = [...value];
              next[index] = { ...subtask, note: event.target.value };
              update(next);
            }}
          />
          <Button
            variant="ghost"
            aria-label="删除子任务"
            onClick={() => update(value.filter((_, item_index) => item_index !== index))}
          >
            <Trash2 size={15} />
          </Button>
        </div>
      ))}
      <Button
        variant="ghost"
        className="self-start"
        onClick={() => update([...value, { id: null, title: "", note: "", done: false }])}
      >
        <Plus size={14} />
        添加子任务
      </Button>
    </div>
  );
}

/** 把既有记录的子任务转成编辑态输入：保留 id 与完成状态。 */
export function toSubtaskInputs(subtasks: SubTask[]): SubTaskInput[] {
  return subtasks.map((subtask) => ({
    id: subtask.id,
    title: subtask.title,
    note: subtask.note,
    done: subtask.done,
  }));
}
