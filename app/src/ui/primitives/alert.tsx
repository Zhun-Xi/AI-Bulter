import { useId, useRef, type ReactNode } from "react";
import { cn } from "@/shared/lib/cn";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { OverlayPortal, useFocusTrap, useScrollLock } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import { DURATION_QUICK, DURATION_SMOOTH, EASE_IN, EASE_OUT } from "@/ui/motion/curves";
import { LiquidGlassSurface } from "./liquid_glass";

/**
 * 标准提醒按钮语义：
 * - cancel：次要/取消操作（左侧柔和胶囊按钮）；
 * - default：主要确认操作（主题强调色实心胶囊按钮）；
 * - destructive：不可逆危险/删除操作（警示红实心胶囊按钮）。
 */
export type AlertActionVariant = "cancel" | "default" | "destructive";

export interface AlertAction {
  label: string;
  onClick?: () => void | Promise<void>;
  variant?: AlertActionVariant;
  disabled?: boolean;
}

export interface AlertProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** 可选的正文补充（例如待删除记忆的内容摘要）。 */
  children?: ReactNode;
  /** 操作按钮；1 个时通栏，2 个时左右并排，3 个及以上竖排。 */
  actions: AlertAction[];
  /** 点遮罩是否关闭；按 Apple HIG 提醒规范，默认需要显式点击按钮做决定。 */
  close_on_mask_click?: boolean;
  className?: string;
}

const MASK_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0" },
    to: { opacity: "1" },
    duration: DURATION_QUICK,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1" },
    to: { opacity: "0" },
    duration: DURATION_QUICK,
    easing: EASE_IN,
  },
};

const CARD_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0", transform: "scale(0.92)" },
    to: { opacity: "1", transform: "scale(1)" },
    duration: DURATION_SMOOTH - 40,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1", transform: "scale(1)" },
    to: { opacity: "0", transform: "scale(0.96)" },
    duration: DURATION_QUICK - 20,
    easing: EASE_IN,
  },
};

const ACTION_VARIANT_CLASS: Record<AlertActionVariant, string> = {
  cancel: "bg-fg/[0.08] text-fg font-medium hover:bg-fg/[0.12] active:bg-fg/[0.16]",
  default:
    "bg-accent text-accent-fg font-semibold shadow-[0_1px_2px_rgba(16,24,40,.14)] hover:opacity-92 active:opacity-85",
  destructive:
    "bg-danger text-fg-inverse font-semibold shadow-[0_1px_2px_rgba(217,75,69,.28)] hover:bg-danger/92 active:bg-danger/85",
};

/**
 * 标准提醒弹窗（参考 Apple HIG Alerts）。
 *
 * 在桌面与手机端始终居中显示为高圆角毛玻璃卡片：无拖拽把手、无右上角关闭键、
 * 无分隔线；标题与描述左对齐，底部为胶囊形操作按钮。
 */
export function Alert({
  open,
  onOpenChange,
  title,
  description,
  children,
  actions,
  close_on_mask_click = false,
  className,
}: AlertProps) {
  const { is_open, setOpen } = useOverlayState({
    open,
    on_open_change: onOpenChange,
  });
  const content_ref = useRef<HTMLDivElement | null>(null);
  const title_id = useId();
  const description_id = useId();

  useFocusTrap(content_ref, is_open, true);
  useScrollLock(is_open);

  const has_two_actions = actions.length === 2;

  return (
    <OverlayPortal>
      <Presence
        open={is_open}
        motion={MASK_MOTION}
        className="fixed left-0 top-[var(--app-top)] z-50 h-[var(--app-height)] w-full bg-[#101828]/28"
        onClick={close_on_mask_click ? () => setOpen(false) : undefined}
      />
      <Presence
        asChild
        open={is_open}
        motion={CARD_MOTION}
        role="alertdialog"
        aria-modal
        aria-labelledby={title_id}
        aria-describedby={description ? description_id : undefined}
        className={cn(
          "fixed left-1/2 top-[calc(var(--app-top)+var(--app-height)/2)] z-50",
          "w-[min(340px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2",
          "rounded-[30px] shadow-float",
          className,
        )}
      >
        <LiquidGlassSurface
          asChild
          variant="card"
          requireRefractionInLight={false}
          tintMode="uniform"
          tintAlpha={0.78}
          light_group="modal"
        >
          <div ref={content_ref} className="relative z-10 flex flex-col p-6">
            <div className="text-left">
              <h2
                id={title_id}
                className="text-[17px] font-semibold leading-[1.35] tracking-[-0.015em] text-fg"
              >
                {title}
              </h2>
              {description ? (
                <p
                  id={description_id}
                  className="mt-2 text-[14px] leading-[1.55] text-fg-soft"
                >
                  {description}
                </p>
              ) : null}
            </div>

            {children ? <div className="mt-3.5">{children}</div> : null}

            <div
              className={cn(
                "mt-6",
                has_two_actions ? "grid grid-cols-2 gap-3" : "flex flex-col gap-2.5",
              )}
            >
              {actions.map((action, index) => {
                const variant = action.variant ?? "default";
                return (
                  <button
                    key={`${action.label}-${index}`}
                    type="button"
                    disabled={action.disabled}
                    onClick={() => void action.onClick?.()}
                    className={cn(
                      "inline-flex h-11 min-h-11 w-full items-center justify-center rounded-pill px-4 text-[15px] leading-none",
                      "transition-[background-color,opacity,transform] duration-[var(--duration-instant)]",
                      "active:scale-[0.97] motion-reduce:transition-none",
                      "disabled:cursor-not-allowed disabled:opacity-50",
                      ACTION_VARIANT_CLASS[variant],
                    )}
                  >
                    {action.label}
                  </button>
                );
              })}
            </div>
          </div>
        </LiquidGlassSurface>
      </Presence>
    </OverlayPortal>
  );
}
