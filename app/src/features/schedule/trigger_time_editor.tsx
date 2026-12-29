import type { TriggerSpec } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { DateInput } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import { TRIGGER_KIND_OPTIONS, WEEKDAY_OPTIONS, validateTrigger } from "./schedule_format";

export interface TriggerTimeEditorProps {
  value: TriggerSpec;
  on_change: (next: TriggerSpec) => void;
  error?: string | null;
}

function parseWeekdays(date_value: string): string[] {
  const parsed = date_value
    .split(/[,，、\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : ["1"];
}

/** 触发时间：日期段（指定日期/每天/每周几/每月几号/每年几月几日）+ 时刻。 */
export function TriggerTimeEditor({ value, on_change, error }: TriggerTimeEditorProps) {
  // 直接从 prop 派生勾选状态，外部切换记录/类型时自动同步，不会残留旧状态。
  const weekdays = value.dateKind === "weekday" ? parseWeekdays(value.dateValue) : ["1"];

  function changeKind(kind: TriggerSpec["dateKind"]): void {
    const next: TriggerSpec = { ...value, dateKind: kind };
    if (kind === "every_day") {
      next.dateValue = "";
    } else if (kind === "weekday") {
      next.dateValue = weekdays.join(",");
    } else if (kind === "day_of_month") {
      next.dateValue = "1";
    } else if (kind === "month_day") {
      next.dateValue = "01-01";
    } else {
      next.dateValue = toDateString(new Date());
    }
    on_change(next);
  }

  function toggleWeekday(day: string): void {
    const next = weekdays.includes(day)
      ? weekdays.filter((item) => item !== day)
      : [...weekdays, day].sort();
    // 至少保留一天：全不选时这条提醒等于不存在。
    if (next.length === 0) {
      return;
    }
    on_change({ ...value, dateValue: next.join(",") });
  }

  const self_error = validateTrigger(value);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 rounded-control bg-hover p-3 md:flex-row md:items-center">
        <SelectDropdown
          aria_label="触发日期段"
          className="w-full md:w-40"
          value={value.dateKind}
          options={TRIGGER_KIND_OPTIONS}
          onChange={(next) => changeKind(next as TriggerSpec["dateKind"])}
        />

        {value.dateKind === "absolute" ? (
          <DateInput
            aria-label="触发日期"
            value={value.dateValue}
            onChange={(event) => on_change({ ...value, dateValue: event.target.value })}
          />
        ) : value.dateKind === "weekday" ? (
          <div
            role="group"
            aria-label="周几（可多选）"
            className="grid grid-cols-4 gap-1.5 md:flex md:flex-wrap"
          >
            {WEEKDAY_OPTIONS.map((option) => {
              const is_selected = weekdays.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={is_selected}
                  onClick={() => toggleWeekday(option.value)}
                  className={cn(
                    "touch:min-h-11 rounded-pill px-2.5 py-1 text-[12.5px] transition-colors",
                    is_selected
                      ? "bg-accent text-accent-fg"
                      : "bg-surface text-fg-soft hover:text-fg",
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        ) : value.dateKind === "day_of_month" ? (
          <input
            type="number"
            min={1}
            max={31}
            inputMode="numeric"
            aria-label="几号"
            placeholder="几号"
            value={value.dateValue}
            onChange={(event) => on_change({ ...value, dateValue: event.target.value })}
            className="h-10 touch:min-h-11 touch:text-[16px] w-full rounded-control border border-line-strong bg-surface px-3 text-[14px] text-fg focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft"
          />
        ) : value.dateKind === "month_day" ? (
          <DateInput
            aria-label="几月几日"
            // 借用 2000 年（闰年）承载「月-日」，只用它的月日部分。
            value={value.dateValue ? `2000-${value.dateValue}` : ""}
            onChange={(event) =>
              on_change({ ...value, dateValue: event.target.value.slice(5) })
            }
          />
        ) : null}

        <input
          type="time"
          aria-label="触发时刻"
          value={value.timeOfDay.slice(0, 5)}
          onChange={(event) =>
            on_change({ ...value, timeOfDay: `${event.target.value}:00` })
          }
          className="h-10 touch:min-h-11 touch:text-[16px] w-full rounded-control border border-line-strong bg-surface px-3 text-[14px] text-fg focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft md:w-36"
        />
      </div>
      {error ?? self_error ? (
        <p className="text-[12px] text-danger">{error ?? self_error}</p>
      ) : null}
    </div>
  );
}

function toDateString(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 新建触发时间的默认值：今天 09:00。 */
export function createDefaultTrigger(): TriggerSpec {
  return { dateKind: "absolute", dateValue: toDateString(new Date()), timeOfDay: "09:00:00" };
}
