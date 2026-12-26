import type { ReactNode } from "react";
import type { WidgetSize } from "@/types/domain";
import { ScheduleDayWidget } from "./schedule_day_widget";
import { ScheduleDeadlineWidget } from "./schedule_deadline_widget";
import { ScheduleEventWidget } from "./schedule_event_widget";
import { ScheduleOverdueWidget } from "./schedule_overdue_widget";
import { ScheduleReminderWidget } from "./schedule_reminder_widget";

export interface WidgetRenderProps<T = unknown> {
  size: WidgetSize;
  props: T;
}

export interface WidgetTypeDefinition<T = unknown> {
  type: string;
  sizes: WidgetSize[];
  defaultSize: WidgetSize;
  render: (ctx: WidgetRenderProps<T>) => ReactNode;
}

export type WidgetOwner =
  | { kind: "builtin" }
  | { kind: "plugin"; pluginId: string };

const registry = new Map<string, WidgetTypeDefinition>();

/**
 * 注册小组件类型。内置类型由本模块注册；插件类型必须以 `${pluginId}.` 开头，
 * 不能覆盖已有 type；重复注册报错并记录日志。
 */
export function registerWidgetType(
  owner: WidgetOwner,
  definition: WidgetTypeDefinition,
): void {
  const type = definition.type.trim();
  if (!type) {
    console.error("[widget-registry] 小组件类型名不能为空");
    throw new Error("小组件类型名不能为空");
  }
  if (owner.kind === "plugin" && !type.startsWith(`${owner.pluginId}.`)) {
    console.error(
      `[widget-registry] 插件 ${owner.pluginId} 的小组件类型 ${type} 缺少前缀`,
    );
    throw new Error("插件小组件类型必须以插件 id 前缀开头");
  }
  if (registry.has(type)) {
    console.error(`[widget-registry] 小组件类型 ${type} 重复注册`);
    throw new Error(`小组件类型 ${type} 重复注册`);
  }
  const sizes = Array.from(new Set(definition.sizes));
  const default_size = sizes.includes(definition.defaultSize)
    ? definition.defaultSize
    : sizes[0] ?? "2x1";
  registry.set(type, { ...definition, type, sizes, defaultSize: default_size });
}

export function resolveWidgetType(type: string): WidgetTypeDefinition | null {
  return registry.get(type) ?? null;
}

registerWidgetType(
  { kind: "builtin" },
  {
    type: "schedule_day",
    sizes: ["2x1", "2x2"],
    defaultSize: "2x1",
    render: ({ size, props }) => <ScheduleDayWidget size={size} props={props} />,
  },
);

registerWidgetType(
  { kind: "builtin" },
  {
    type: "schedule_event",
    sizes: ["1x1"],
    defaultSize: "1x1",
    render: ({ size, props }) => <ScheduleEventWidget size={size} props={props} />,
  },
);

registerWidgetType(
  { kind: "builtin" },
  {
    type: "schedule_reminder",
    sizes: ["1x1"],
    defaultSize: "1x1",
    render: ({ size, props }) => <ScheduleReminderWidget size={size} props={props} />,
  },
);

registerWidgetType(
  { kind: "builtin" },
  {
    type: "schedule_deadline",
    sizes: ["1x1"],
    defaultSize: "1x1",
    render: ({ size, props }) => <ScheduleDeadlineWidget size={size} props={props} />,
  },
);

registerWidgetType(
  { kind: "builtin" },
  {
    type: "schedule_overdue",
    sizes: ["2x1", "2x2"],
    defaultSize: "2x1",
    render: ({ size, props }) => <ScheduleOverdueWidget size={size} props={props} />,
  },
);
