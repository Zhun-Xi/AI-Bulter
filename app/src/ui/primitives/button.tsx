import type {
  ComponentProps,
  MouseEvent,
  PointerEvent,
  ReactNode,
} from "react";
import { cn } from "@/shared/lib/cn";
import { usePointerLight } from "@/ui/motion/use_light_field";
import { LiquidGlassSurface } from "./liquid_glass";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "tonal";
export type ButtonSize = "sm" | "md" | "lg";

/**
 * 按钮变体。
 *
 * `primary` 是全站唯一带主题强调色实底的按钮，一个内容画面里最多出现一次；
 * 其余操作用 `secondary`（白底描边）、`ghost`（无底）、`tonal`（强调色浅底）
 * 与 `danger`（浅红底）。
 */
const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary:
    "bg-accent text-accent-fg shadow-[0_1px_2px_rgba(16,24,40,.12)] hover:opacity-92 active:opacity-85 disabled:bg-line disabled:text-muted disabled:shadow-none",
  secondary:
    "border border-line-strong bg-surface text-fg hover:bg-hover disabled:text-muted disabled:opacity-60",
  ghost: "text-fg-soft hover:bg-hover hover:text-fg disabled:text-muted disabled:opacity-60",
  danger:
    "bg-danger-soft text-danger hover:bg-danger/15 disabled:text-danger/50 disabled:opacity-60",
  tonal:
    "bg-accent-soft text-accent hover:bg-accent/15 active:bg-accent/20 disabled:bg-line disabled:text-muted",
};

// 触控环境下（touch 变体）统一抬到 44px 热区；桌面保持紧凑。
const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: "h-8 touch:min-h-11 px-3 text-[13px]",
  md: "h-9 touch:min-h-11 px-4 text-[14px]",
  lg: "h-11 touch:min-h-12 px-5 text-[15px]",
};

export interface ButtonProps extends ComponentProps<"button"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function Button({
  variant = "secondary",
  size = "md",
  type = "button",
  className,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-control font-medium",
        "transition-[background-color,border-color,color,opacity,transform] duration-[var(--duration-instant)]",
        // 按压缩放只给细指针（鼠标）：触控端缩放会把 44px 热区一起缩小。
        "fine:active:scale-[0.97] motion-reduce:transition-none",
        "disabled:cursor-not-allowed",
        VARIANT_CLASS[variant],
        SIZE_CLASS[size],
        className,
      )}
      {...props}
    />
  );
}

export interface IconButtonProps
  extends Omit<ComponentProps<"button">, "children" | "aria-label"> {
  /** 供无障碍与原生 hover 提示使用。 */
  label: string;
  variant?: "ghost" | "secondary" | "primary";
  size?: "xs" | "sm" | "md" | "lg";
  children: ReactNode;
}

export function IconButton({
  label,
  variant = "ghost",
  size = "md",
  type = "button",
  className,
  children,
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full text-fg-soft",
        "transition-[color,background-color,opacity,transform] duration-[var(--duration-instant)]",
        "fine:active:scale-[0.94] motion-reduce:transition-none",
        "hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
        variant === "secondary" && "border border-line-strong bg-surface text-fg",
        variant === "primary" && "bg-accent text-accent-fg hover:bg-accent hover:opacity-92",
        size === "xs" && "size-7 touch:size-11",
        size === "sm" && "size-8 touch:size-11",
        size === "md" && "size-9 touch:size-11",
        size === "lg" && "size-11 touch:size-12",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

export interface CircleButtonProps extends Omit<IconButtonProps, "variant" | "size"> {
  /** 按下 / 点击时是否向全局光场激发点光源（默认 true） */
  emit_light?: boolean;
}

/**
 * 顶栏悬浮圆形液态玻璃按钮。
 *
 * 采用 Apple HIG Regular 级液态玻璃材质：透出背景光影，同时在深色消息气泡
 * 滚动经过时维持高对比度图标可读性。默认作为点光源发射器与受光面接入光场。
 */
export function CircleButton({
  label,
  className,
  children,
  type = "button",
  emit_light = true,
  onPointerDown,
  onClick,
  ...props
}: CircleButtonProps) {
  const pointer_light = usePointerLight({ intensity: 0.8, rim_radius: 180 });

  function handlePointerDown(event: PointerEvent<HTMLButtonElement>): void {
    if (emit_light && event.button === 0) {
      pointer_light.on_pointer_down(event);
    }
    onPointerDown?.(event);
  }

  function handleClick(event: MouseEvent<HTMLButtonElement>): void {
    // 键盘触发的 click（detail === 0）在圆心补一次脉冲；指针点击由抬起事件在落点激发。
    if (emit_light && event.detail === 0) {
      pointer_light.pulse_from_keyboard_click(event.currentTarget);
    }
    onClick?.(event);
  }

  return (
    <LiquidGlassSurface
      asChild
      variant="capsule"
      requireRefractionInLight={false}
      tintMode="subtle"
      tintAlpha={0.52}
    >
      <button
        type={type}
        aria-label={label}
        title={label}
        onPointerDown={handlePointerDown}
        onClick={handleClick}
        className={cn(
          "relative inline-flex size-11 shrink-0 items-center justify-center rounded-full text-fg",
          "transition-[transform,box-shadow] duration-[var(--duration-instant)]",
          "fine:hover:shadow-[0_2px_6px_rgba(16,24,40,.10)]",
          "fine:active:scale-[0.95] motion-reduce:transition-none",
          "disabled:cursor-not-allowed disabled:opacity-45",
          className,
        )}
        {...props}
      >
        <span className="relative z-10 inline-flex items-center justify-center">
          {children}
        </span>
      </button>
    </LiquidGlassSurface>
  );
}
