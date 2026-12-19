import type { RepeatEnd, RepeatRule, RepeatUnit } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { DateInput } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import { Switch } from "@/ui/primitives/switch";
import {
  describeRepeat,
  REPEAT_END_OPTIONS,
  REPEAT_KIND_OPTIONS,
  REPEAT_UNIT_OPTIONS,
  validateRepeatRule,
} from "./schedule_format";

export interface RepeatRuleEditorProps {
  /** 后端的附加提醒里这个字段可缺省（`repeatRule?`），所以这里也接受 undefined。 */
  value: RepeatRule | null | undefined;
  on_change: (next: RepeatRule | null) => void;
  /** 外部（与触发时间相容性）带下来的错误文案。 */
  error?: string | null;
  title?: string;
  hint?: string;
}

/** 重复规则：类型 + 自定义间隔 + 结束条件；带实时摘要。 */
export function RepeatRuleEditor({
  value,
  on_change,
  error,
  title = "重复",
  hint,
}: RepeatRuleEditorProps) {
  const is_enabled = value !== null;
  const summary = value ? describeRepeat(value) : null;
  const self_error = value ? validateRepeatRule(value) : null;

  function enable(): void {
    on_change({ kind: "daily", end: { kind: "never" } });
  }

  function patch(next: Partial<RepeatRule>): void {
    if (!value) {
      return;
    }
    on_change({ ...value, ...next });
  }

  function changeEndKind(kind: RepeatEnd["kind"]): void {
    if (!value) {
      return;
    }
    if (kind === "never") {
      patch({ end: { kind: "never" } });
    } else if (kind === "count") {
      patch({ end: { kind: "count", count: 2 } });
    } else {
      patch({ end: { kind: "until", date: toDateString(new Date()) } });
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[14px] text-fg">{title}</p>
          <p className="mt-0.5 text-[12.5px] leading-snug text-muted">
            {summary ?? hint ?? "单次执行"}
          </p>
        </div>
        <Switch
          aria_label="启用重复"
          checked={is_enabled}
          onCheckedChange={(checked) => (checked ? enable() : on_change(null))}
        />
      </div>

      {value ? (
        <div className="flex flex-col gap-2 rounded-control bg-hover p-3">
          <SelectDropdown
            aria_label="重复类型"
            className="w-full md:w-40"
            value={value.kind}
            options={REPEAT_KIND_OPTIONS}
            onChange={(next) => {
              const kind = next as RepeatRule["kind"];
              if (kind === "custom") {
                on_change({
                  kind,
                  unit: value.unit ?? "day",
                  interval: Math.max(1, value.interval ?? 1),
                  end: value.end,
                });
                return;
              }
              on_change({ kind, end: value.end });
            }}
          />

          {value.kind === "custom" ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] text-fg-soft">每隔</span>
              <input
                type="number"
                min={1}
                inputMode="numeric"
                aria-label="重复间隔"
                value={value.interval ?? 1}
                onChange={(event) =>
                  patch({ interval: Math.max(1, Number(event.target.value) || 1) })
                }
                className="h-10 touch:min-h-11 touch:text-[16px] w-20 rounded-control border border-line-strong bg-surface px-3 text-[14px] text-fg focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft"
              />
              <SelectDropdown
                aria_label="间隔单位"
                className="w-28"
                value={value.unit ?? "day"}
                options={REPEAT_UNIT_OPTIONS}
                onChange={(next) => patch({ unit: next as RepeatUnit })}
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-fg-soft">结束：</span>
            <SelectDropdown
              aria_label="结束条件"
              className="w-36"
              value={value.end.kind}
              options={REPEAT_END_OPTIONS}
              onChange={(next) => changeEndKind(next as RepeatEnd["kind"])}
            />
            {value.end.kind === "count" ? (
              <input
                type="number"
                min={1}
                inputMode="numeric"
                aria-label="重复次数"
                value={value.end.count}
                onChange={(event) =>
                  patch({
                    end: { kind: "count", count: Math.max(1, Number(event.target.value) || 1) },
                  })
                }
                className="h-10 touch:min-h-11 touch:text-[16px] w-24 rounded-control border border-line-strong bg-surface px-3 text-[14px] text-fg focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft"
              />
            ) : value.end.kind === "until" ? (
              <DateInput
                aria-label="截止日期"
                value={value.end.date}
                onChange={(event) => patch({ end: { kind: "until", date: event.target.value } })}
              />
            ) : null}
          </div>
        </div>
      ) : null}

      {error ?? self_error ? (
        <p className={cn("text-[12px] text-danger")}>{error ?? self_error}</p>
      ) : null}
    </div>
  );
}

function toDateString(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
