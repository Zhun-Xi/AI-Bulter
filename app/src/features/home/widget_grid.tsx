import type { CSSProperties } from "react";
import type { MatchedWidget, WidgetSize } from "@/types/domain";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { resolveWidgetType } from "./widgets/registry";
import { UnknownWidgetCard } from "./widgets/unknown_widget_card";

/** 首页小组件网格几何常量（真机视觉联调只改这里）。 */
export const HOME_GRID_ROW_PX = 184;
export const HOME_GRID_GAP_PX = 12;
const GRID_COLUMNS_BY_BREAKPOINT = {
  narrow: 2,
  medium: 3,
  wide: 4,
} as const;

function resolveSpan(size: WidgetSize): { column: number; row: number } {
  if (size === "2x2") {
    return { column: 2, row: 2 };
  }
  if (size === "2x1") {
    return { column: 2, row: 1 };
  }
  return { column: 1, row: 1 };
}

/** 主动服务命中小组件网格：2/3/4 列断点，行高 184px，间距 12px，支持 1x1/2x1/2x2。 */
export function WidgetGrid({ widgets }: { widgets: MatchedWidget[] }) {
  const breakpoint = useBreakpoint();
  const columns = GRID_COLUMNS_BY_BREAKPOINT[breakpoint];

  return (
    <div className="mx-auto w-full max-w-[780px] px-3 md:px-6">
      <div
        className="w-full"
        style={
          {
            display: "grid",
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gridAutoRows: `${HOME_GRID_ROW_PX}px`,
            gridAutoFlow: "row",
            gap: `${HOME_GRID_GAP_PX}px`,
          } as CSSProperties
        }
      >
        {widgets.map((widget) => {
          const definition = resolveWidgetType(widget.type);
          const effective_size =
            definition && !definition.sizes.includes(widget.size)
              ? definition.defaultSize
              : widget.size;
          const span = resolveSpan(effective_size);
          const cell_style: CSSProperties = {
            gridColumn: `span ${span.column}`,
            gridRow: `span ${span.row}`,
            minWidth: 0,
          };
          return (
            <div key={widget.instanceId} style={cell_style}>
              {definition ? (
                definition.render({ size: effective_size, props: widget.props })
              ) : (
                <UnknownWidgetCard type={widget.type} size={effective_size} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
