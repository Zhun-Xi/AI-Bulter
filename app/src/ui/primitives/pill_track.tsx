import {
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { usePillIndicator } from "@/ui/motion/use_pill_indicator";
import { useLightEmitter } from "@/ui/motion/use_light_field";
import { LiquidGlassSurface } from "./liquid_glass";

export interface PillItem<T extends string = string> {
  value: T;
  label: string;
  icon?: LucideIcon;
  /** 带 href 的项按导航语义渲染为链接 / tab；否则按选择语义渲染为 radio。 */
  href?: string;
}

export interface PillTrackProps<T extends string = string> {
  items: PillItem<T>[];
  value: T;
  onChange: (value: T) => void;
  aria_label: string;
  /** glass：底栏液态玻璃胶囊；surface：页面内浅灰轨道白色滑块。 */
  variant?: "glass" | "surface";
  /** 轨道方向：horizontal 横向（默认）/ vertical 纵向图标轨。 */
  orientation?: "horizontal" | "vertical";
  /** 仅显示图标，视觉隐藏标签（标签仍用于 aria-label / title）。 */
  icon_only?: boolean;
  /** 仅纵向玻璃图标轨：悬停或键盘聚焦时向右展开并显示标签。 */
  expand_on_hover?: boolean;
  /** `expand_on_hover` 展开态的轨道宽度（px 或 CSS 长度）；默认 96px。 */
  expanded_width?: number | string;
  /** 玻璃轨道的胶囊着色强度；默认 0.44。 */
  tint_alpha?: number;
  /** surface 尺寸档位；glass 恒为 tab 布局。 */
  size?: "sm" | "md" | "tab";
  /** 允许长文案在窄屏上自然折成两行。 */
  multiline?: boolean;
  className?: string;
  /** 导航型项的跳转回调；不传时沿用链接原生 hash 跳转。 */
  on_navigate?: (value: string) => void;
  /** 额外的重新同步依据（例如路径名）。 */
  sync_key?: string;
}

const GLASS_ITEM_CLASS =
  "relative z-10 flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-[3px] rounded-pill text-[10.5px] leading-none tracking-[0.01em] transition-[color,transform] duration-[var(--duration-instant)] ease-[var(--ease-out)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent fine:active:scale-[0.94] motion-reduce:transition-none motion-reduce:active:scale-100";

function renderIcon(
  icon: LucideIcon,
  is_selected: boolean,
  size: number,
  className?: string,
): ReactNode {
  const Icon = icon;
  return (
    <Icon
      size={size}
      strokeWidth={is_selected ? 2.15 : 1.75}
      className={className}
      aria-hidden="true"
    />
  );
}

/**
 * 唯一分段 / 页签选择器。
 *
 * 底栏（glass 变体）与所有页面内分段选择器（surface 变体）共用同一套
 * `pill_physics` 物理状态机：按住回弹、横向拖动跟手拉伸、松手速度吸附。
 * 拖动与吸附期间只写 DOM，不触发 React 重渲染；键盘、焦点与 ARIA 语义内置。
 */
export function PillTrack<T extends string = string>({
  items,
  value,
  onChange,
  aria_label,
  variant = "surface",
  orientation = "horizontal",
  icon_only = false,
  expand_on_hover = false,
  expanded_width = 96,
  tint_alpha = 0.44,
  size = "md",
  multiline = false,
  className,
  on_navigate,
  sync_key,
}: PillTrackProps<T>) {
  const item_refs = useRef<(HTMLElement | null)[]>([]);
  const light_emitter = useLightEmitter();

  const active_index = items.findIndex((item) => item.value === value);
  const is_navigation = variant === "glass" || items.some((item) => Boolean(item.href));
  const is_glass = variant === "glass" || size === "tab";
  const is_vertical = orientation === "vertical";
  const is_expanding_rail = is_glass && is_vertical && expand_on_hover;
  const expanded_width_css =
    typeof expanded_width === "number" ? `${expanded_width}px` : expanded_width;

  const { bar_ref, pill_ref, scrub_index, handle_pointer_down, is_click_suppressed } =
    usePillIndicator({
      item_count: items.length,
      active_index,
      variant: is_glass ? "glass" : "surface",
      orientation,
      sync_key: sync_key ?? value,
      on_scrub_preview: (index) => {
        const item = items[index];
        if (!item || is_navigation) {
          return;
        }
        if (item.value !== value) {
          onChange(item.value);
        }
      },
      on_scrub_commit: (index) => {
        const item = items[index];
        if (!item) {
          return;
        }
        if (is_navigation) {
          if (item.value !== value) {
            navigateItem(item);
          }
          return;
        }
        if (item.value !== value) {
          onChange(item.value);
        }
      },
      on_pill_move: is_glass
        ? (pointer_x, pointer_y, bar) => {
            light_emitter.update_continuous("tab-pill", pointer_x, pointer_y, {
              source_el: bar,
            });
          }
        : undefined,
      on_pill_release: is_glass
        ? () => {
            light_emitter.release_continuous("tab-pill");
          }
        : undefined,
    });

  const visual_active_index = scrub_index ?? active_index;

  function navigateItem(item: PillItem<T>): void {
    if (on_navigate) {
      on_navigate(item.value);
      return;
    }
    if (item.href) {
      window.location.hash = item.href.startsWith("#") ? item.href.slice(1) : item.href;
    }
  }

  function handleItemClick(
    event: MouseEvent<HTMLElement>,
    item: PillItem<T>,
    index: number,
  ): void {
    if (is_click_suppressed()) {
      event.preventDefault();
      return;
    }
    if (is_glass) {
      // 指针点击在真实指尖/光标落点激发；键盘触发（或无坐标的合成点击）退回元素中心。
      if (event.detail === 0 || (event.clientX === 0 && event.clientY === 0)) {
        light_emitter.pulse_from_element(event.currentTarget, { intensity: 0.9 });
      } else {
        light_emitter.pulse_at_point(event.clientX, event.clientY, {
          intensity: 0.9,
          source_el: event.currentTarget,
        });
      }
    }
    if (!is_navigation) {
      if (item.value !== value) {
        onChange(item.value);
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    if (item.value === value) {
      event.preventDefault();
      return;
    }
    if (on_navigate) {
      event.preventDefault();
      on_navigate(item.value);
      return;
    }
    if (!item.href) {
      event.preventDefault();
      onChange(item.value);
    }
    // 无 on_navigate 且有 href 时放行原生 hash 跳转。
    void index;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>, index: number): void {
    if (items.length <= 1) {
      return;
    }
    let next_index = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next_index = (index + 1) % items.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next_index = (index - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      next_index = 0;
    } else if (event.key === "End") {
      next_index = items.length - 1;
    }
    if (next_index < 0) {
      return;
    }
    event.preventDefault();
    const target_item = items[next_index];
    if (!target_item) {
      return;
    }
    item_refs.current[next_index]?.focus();
    if (is_navigation) {
      navigateItem(target_item);
    } else if (target_item.value !== value) {
      onChange(target_item.value);
    }
  }

  const track_children = (
    <>
      {/* 选中胶囊：glass 用 clip-path（可拉伸变形），surface 用 transform + 尺寸并保留阴影。 */}
      <span
        ref={pill_ref}
        aria-hidden="true"
        className={cn(
          "pointer-events-none",
          is_glass
            ? "absolute inset-0 z-[3] bg-[var(--color-tab-pill-bg)]"
            : "absolute left-0 top-0 z-[1] rounded-full bg-surface shadow-[var(--shadow-segment-pill)]",
        )}
        style={{ opacity: 0 }}
      />

      {items.map((item, index) => {
        const is_selected = visual_active_index === index;
        const is_active = active_index === index;
        const common_props = {
          "data-pill-item": "",
          "data-active": is_active ? "true" : undefined,
          ...(icon_only
            ? {
                "aria-label": item.label,
                ...(is_expanding_rail ? {} : { title: item.label }),
              }
            : {}),
          tabIndex: is_active || (active_index < 0 && index === 0) ? 0 : -1,
          onClick: (event: MouseEvent<HTMLElement>) => handleItemClick(event, item, index),
          onKeyDown: (event: KeyboardEvent<HTMLElement>) => handleKeyDown(event, index),
          className: cn(
            is_glass
              ? GLASS_ITEM_CLASS
              : "relative z-10 flex flex-1 items-center justify-center rounded-full text-center font-medium transition-colors duration-[var(--duration-quick)] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent",
            is_glass &&
              is_vertical &&
              (is_expanding_rail
                ? "h-11 w-[calc(var(--pill-rail-expanded-width)-8px)] min-h-0 flex-none shrink-0 flex-row justify-start gap-2.5 px-3 text-[14px] tracking-normal"
                : "size-11 min-h-0 flex-none shrink-0 gap-0"),
            !is_glass && size === "sm" && "min-h-8 min-w-[40px] px-2 py-1 text-[12px]",
            !is_glass &&
              size !== "sm" &&
              (multiline
                ? "min-h-10 touch:min-h-11 min-w-0 px-2 py-1.5 text-[11.5px] leading-[1.3] sm:px-2.5 sm:text-[12.5px]"
                : "min-h-9 touch:min-h-11 min-w-0 px-2.5 py-1.5 text-[13px]"),
            !is_glass &&
              (multiline ? "whitespace-normal text-balance" : "whitespace-nowrap truncate"),
            is_glass
              ? is_selected
                ? "font-semibold text-[var(--color-tab-active-fg)]"
                : cn(
                    "font-medium text-[var(--color-tab-inactive-fg)]",
                    is_vertical && "hover:text-fg",
                  )
              : is_selected
                ? "text-fg"
                : "text-fg-soft hover:text-fg",
          ),
        };

        if (is_glass) {
          const content = is_expanding_rail ? (
            <>
              {item.icon ? renderIcon(item.icon, is_selected, 20, "shrink-0") : null}
              {icon_only ? (
                <span
                  className={cn(
                    "shrink-0 whitespace-nowrap opacity-0",
                    "transition-opacity duration-[var(--duration-quick)] ease-[var(--ease-out)] motion-reduce:transition-none",
                    "fine:group-hover:opacity-100",
                    "group-has-[:focus-visible]:opacity-100",
                  )}
                >
                  {item.label}
                </span>
              ) : (
                <span>{item.label}</span>
              )}
            </>
          ) : (
            <>
              {item.icon ? renderIcon(item.icon, is_selected, is_vertical ? 20 : 21) : null}
              {icon_only ? null : <span>{item.label}</span>}
            </>
          );
          if (item.href) {
            return (
              <a
                key={item.value}
                ref={(element) => {
                  item_refs.current[index] = element;
                }}
                href={item.href}
                role="tab"
                aria-selected={is_active}
                aria-current={is_active ? "page" : undefined}
                draggable={false}
                {...common_props}
              >
                {content}
              </a>
            );
          }
          return (
            <button
              key={item.value}
              ref={(element) => {
                item_refs.current[index] = element;
              }}
              type="button"
              role="tab"
              aria-selected={is_active}
              {...common_props}
            >
              {content}
            </button>
          );
        }

        return (
          <button
            key={item.value}
            ref={(element) => {
              item_refs.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={is_active}
            {...common_props}
          >
            {item.icon ? (
              <span className="flex min-w-0 items-center gap-1.5">
                {renderIcon(item.icon, is_selected, 15)}
                <span className="min-w-0 truncate">{item.label}</span>
              </span>
            ) : (
              item.label
            )}
          </button>
        );
      })}
    </>
  );

  const track_props = {
    ref: bar_ref,
    role: is_navigation ? "tablist" : "radiogroup",
    "aria-label": aria_label,
    "data-no-swipe": "",
    onPointerDown: handle_pointer_down,
    style: is_expanding_rail
      ? ({ "--pill-rail-expanded-width": expanded_width_css } as CSSProperties)
      : undefined,
    className: cn(
      "relative flex select-none",
      is_glass
        ? is_vertical
          ? cn(
              "w-fit flex-col items-center gap-1 p-1",
              is_expanding_rail
                ? "group w-[52px] items-start rounded-panel transition-[width,box-shadow] duration-[var(--duration-quick)] ease-[var(--ease-out)] motion-reduce:transition-none fine:hover:w-[var(--pill-rail-expanded-width)] has-[:focus-visible]:w-[var(--pill-rail-expanded-width)]"
                : "rounded-pill",
            )
          : "h-[var(--mobile-tab-bar-height)] items-center rounded-pill p-1"
        : "w-full items-stretch rounded-full bg-fg/[0.055] p-1",
      className,
    ),
  };

  if (is_glass) {
    return (
      <LiquidGlassSurface
        asChild
        variant="capsule"
        requireRefractionInLight={false}
        tintMode="subtle"
        tintAlpha={tint_alpha}
      >
        <div {...track_props}>{track_children}</div>
      </LiquidGlassSurface>
    );
  }

  return <div {...track_props}>{track_children}</div>;
}
