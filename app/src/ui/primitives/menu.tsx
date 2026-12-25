import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject,
} from "react";
import { cn } from "@/shared/lib/cn";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { OverlayPortal } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import { DURATION_QUICK, DURATION_INSTANT, EASE_IN, EASE_OUT } from "@/ui/motion/curves";
import { LiquidGlassSurface } from "./liquid_glass";

const MENU_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0", transform: "scale(0.92)" },
    to: { opacity: "1", transform: "scale(1)" },
    duration: DURATION_QUICK,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1", transform: "scale(1)" },
    to: { opacity: "0", transform: "scale(0.95)" },
    duration: DURATION_INSTANT,
    easing: EASE_IN,
  },
};

/** 菜单与触发点之间的间隙。 */
const MENU_OFFSET = 6;
/** 距屏幕边缘至少留出的距离，长菜单不会被裁掉。 */
const VIEWPORT_PADDING = 8;

export type MenuAlign = "start" | "end";
export type MenuSide = "bottom" | "top";

interface MenuContextValue {
  is_open: boolean;
  setOpen: (open: boolean) => void;
  trigger_ref: RefObject<HTMLButtonElement | null>;
}

const MenuContext = createContext<MenuContextValue | null>(null);

export interface MenuProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

/** 下拉菜单根节点：记住开合状态并接入返回手势——返回键先收起菜单。 */
export function Menu({ open, defaultOpen, onOpenChange, children }: MenuProps) {
  const { is_open, setOpen } = useOverlayState({
    open,
    default_open: defaultOpen,
    on_open_change: onOpenChange,
  });
  const trigger_ref = useRef<HTMLButtonElement | null>(null);
  return (
    <MenuContext.Provider value={{ is_open, setOpen, trigger_ref }}>
      {children}
    </MenuContext.Provider>
  );
}

/**
 * 菜单触发点。必须是 `<button>`：长按菜单挂载在会话行内部时，
 * 触发点就是那一行上的「…」按钮。
 */
export function MenuTrigger({
  children,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  const context = useContext(MenuContext);
  if (!context) {
    throw new Error("MenuTrigger 必须在 Menu 内使用");
  }
  return (
    <button
      ref={context.trigger_ref}
      type="button"
      aria-haspopup="menu"
      aria-expanded={context.is_open}
      onClick={(event) => {
        event.stopPropagation();
        context.setOpen(!context.is_open);
      }}
      className={className}
      {...props}
    >
      {children}
    </button>
  );
}

export interface MenuContentProps {
  children: ReactNode;
  /** 相对触发点的水平对齐。 */
  align?: MenuAlign;
  /** 优先出现在触发点的哪一侧；空间不够时自动翻转。 */
  side?: MenuSide;
  /** 可选锚点坐标（用于右键/长按弹出菜单，传入后优先按该点定位）。 */
  anchor_point?: { x: number; y: number } | null;
  className?: string;
  /** 面板最小宽度（px）。 */
  min_width?: number;
}

/**
 * 菜单面板：按触发点或传入坐标定位，空间不够时自动翻转。
 *
 * `transform-origin` 锚在触发点一侧，所以缩放动画是「从触发点长出来」，
 * 而不是从面板中心凭空出现。
 */
export function MenuContent({
  children,
  align = "end",
  side = "bottom",
  anchor_point = null,
  className,
  min_width = 176,
}: MenuContentProps) {
  const context = useContext(MenuContext);
  if (!context) {
    throw new Error("MenuContent 必须在 Menu 内使用");
  }
  const { is_open, setOpen, trigger_ref } = context;
  const panel_ref = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    origin: string;
    max_height: number;
  } | null>(null);

  const anchor_x = anchor_point?.x ?? null;
  const anchor_y = anchor_point?.y ?? null;

  useLayoutEffect(() => {
    if (!is_open) {
      setPosition(null);
      return;
    }
    const trigger = trigger_ref.current;
    const viewport_width = window.innerWidth;
    const viewport_height = window.innerHeight;
    const panel_width = Math.max(min_width, panel_ref.current?.offsetWidth ?? min_width);
    const panel_height = panel_ref.current?.offsetHeight ?? 0;

    if (anchor_x !== null && anchor_y !== null) {
      const space_below = viewport_height - anchor_y - VIEWPORT_PADDING;
      const space_above = anchor_y - VIEWPORT_PADDING;
      const place_above = panel_height > space_below && space_above > space_below;
      const place_left = anchor_x + panel_width + VIEWPORT_PADDING > viewport_width;
      const left = place_left ? anchor_x - panel_width : anchor_x;
      const top = place_above ? anchor_y - panel_height : anchor_y;

      setPosition({
        top: Math.max(
          VIEWPORT_PADDING,
          Math.min(top, Math.max(VIEWPORT_PADDING, viewport_height - panel_height - VIEWPORT_PADDING)),
        ),
        left: Math.max(
          VIEWPORT_PADDING,
          Math.min(left, Math.max(VIEWPORT_PADDING, viewport_width - panel_width - VIEWPORT_PADDING)),
        ),
        origin: `${place_left ? "right" : "left"} ${place_above ? "bottom" : "top"}`,
        max_height: Math.max(160, place_above ? space_above : space_below),
      });
      return;
    }

    if (!trigger) {
      return;
    }
    const trigger_rect = trigger.getBoundingClientRect();

    const space_below = viewport_height - trigger_rect.bottom - MENU_OFFSET - VIEWPORT_PADDING;
    const space_above = trigger_rect.top - MENU_OFFSET - VIEWPORT_PADDING;
    const place_above =
      side === "top" || (side === "bottom" && panel_height > space_below && space_above > space_below);

    const left =
      align === "end"
        ? Math.min(
            trigger_rect.right - panel_width,
            viewport_width - panel_width - VIEWPORT_PADDING,
          )
        : Math.max(VIEWPORT_PADDING, trigger_rect.left);
    const top = place_above
      ? trigger_rect.top - MENU_OFFSET - panel_height
      : trigger_rect.bottom + MENU_OFFSET;

    setPosition({
      top: Math.max(VIEWPORT_PADDING, top),
      left: Math.max(VIEWPORT_PADDING, left),
      origin: `${align === "end" ? "right" : "left"} ${place_above ? "bottom" : "top"}`,
      max_height: Math.max(160, place_above ? space_above : space_below),
    });
  }, [is_open, align, side, min_width, trigger_ref, anchor_x, anchor_y]);

  // 点面板外关闭；滚动与缩放时跟随触发点（重新定位比固定坐标更稳）。
  useEffect(() => {
    if (!is_open) {
      return;
    }
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target as Node;
      if (panel_ref.current?.contains(target) || trigger_ref.current?.contains(target)) {
        return;
      }
      setOpen(false);
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [is_open, setOpen, trigger_ref]);

  return (
    <OverlayPortal>
      <Presence
        asChild
        open={is_open}
        motion={MENU_MOTION}
        role="menu"
        className={cn(
          "fixed z-50 flex min-w-[176px] flex-col overflow-hidden rounded-card p-1.5 shadow-float",
          className,
        )}
        style={{
          top: position?.top ?? -9999,
          left: position?.left ?? -9999,
          maxHeight: position?.max_height,
          minWidth: min_width,
          transformOrigin: position?.origin,
        }}
      >
        <LiquidGlassSurface
          asChild
          variant="card"
          requireRefractionInLight={false}
          tintMode="uniform"
          tintAlpha={0.78}
          light_group="modal"
        >
          <div>
            <div
              ref={panel_ref}
              className="relative z-10 min-h-0 overflow-y-auto overscroll-contain"
            >
              {children}
            </div>
          </div>
        </LiquidGlassSurface>
      </Presence>
    </OverlayPortal>
  );
}

export interface MenuItemProps {
  children: ReactNode;
  onSelect?: () => void;
  disabled?: boolean;
  tone?: "default" | "danger";
  className?: string;
}

export function MenuItem({ children, onSelect, disabled, tone = "default", className }: MenuItemProps) {
  const context = useContext(MenuContext);
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => {
        if (disabled) {
          return;
        }
        context?.setOpen(false);
        onSelect?.();
      }}
      className={cn(
        "flex w-full touch:min-h-11 items-center gap-2 rounded-control px-2.5 py-2 text-left text-[14px]",
        "transition-colors duration-[var(--duration-instant)] hover:bg-hover",
        "disabled:cursor-not-allowed disabled:text-muted disabled:hover:bg-transparent",
        tone === "danger" ? "text-danger hover:bg-danger-soft" : "text-fg",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-line" />;
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="px-2.5 py-1 text-[12px] font-medium text-muted">{children}</div>;
}
