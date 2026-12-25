import {
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { FileText, Loader2, X } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { OverlayPortal, useScrollLock } from "@/ui/motion/overlay";
import {
  is_image_attachment,
  resolve_attachment_preview_url,
  type AttachmentDisplayLike,
} from "./attachment_model";

export type AttachmentTileVariant = "composer" | "message" | "flight";

export interface AttachmentTileProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  attachment: AttachmentDisplayLike;
  variant?: AttachmentTileVariant;
  /** 正在解析：显示遮罩转圈，但仍保留图片预览与文件名。 */
  pending?: boolean;
  /** 传入时在媒体区右上角渲染圆形删除按钮。 */
  on_remove?: () => void;
}

/**
 * 图片/文件统一卡片：圆角背景 + 内边距，上方媒体区（图片用 img，文件用 icon），
 * 下方文件名，整体竖向排列。输入框、消息列表与飞行层共用同一个 DOM 结构，
 * 因此飞行落地时尺寸与内容天然一致，不会出现样式跳变。
 */
export function AttachmentTile({
  attachment,
  variant = "message",
  pending = false,
  on_remove,
  className,
  ...rest
}: AttachmentTileProps) {
  const preview_url = resolve_attachment_preview_url(attachment);
  const [failed_url, setFailedUrl] = useState<string | null>(null);
  const show_image = Boolean(preview_url) && failed_url !== preview_url;

  useEffect(() => {
    if (preview_url === failed_url) {
      return;
    }
    setFailedUrl(null);
  }, [preview_url, failed_url]);

  function handle_remove(event: MouseEvent<HTMLButtonElement>): void {
    event.stopPropagation();
    on_remove?.();
  }

  function stop_pointer(event: PointerEvent<HTMLButtonElement>): void {
    // 删除按钮要拿焦点与点击，但不能让外层卡片的「保持光标」逻辑吞掉它。
    event.stopPropagation();
  }

  return (
    <div
      {...rest}
      className={cn(
        "relative flex w-[72px] shrink-0 flex-col gap-1 select-none",
        variant === "flight" && "drop-shadow-[0_10px_18px_rgba(16,24,40,0.18)]",
        className,
      )}
    >
      <div
        className={cn(
          "relative flex h-16 w-[72px] items-center justify-center overflow-hidden rounded-[14px] bg-surface/82 p-1",
          "shadow-[inset_0_0_0_0.5px_rgba(27,29,34,0.08)]",
          variant !== "message" && "backdrop-blur-md",
        )}
      >
        {show_image && preview_url ? (
          <img
            src={preview_url}
            alt={attachment.name}
            draggable={false}
            onError={() => setFailedUrl(preview_url)}
            className="size-full rounded-[10px] object-cover"
          />
        ) : (
          <span className="flex size-full items-center justify-center rounded-[10px] bg-hover text-fg-soft">
            {is_image_attachment(attachment) ? (
              <FileText size={24} strokeWidth={1.6} />
            ) : (
              <FileText size={24} strokeWidth={1.6} />
            )}
          </span>
        )}

        {pending ? (
          <span className="absolute inset-0 z-10 flex items-center justify-center bg-surface/60 text-fg-soft">
            <Loader2 size={18} className="animate-spin" />
          </span>
        ) : null}

        {on_remove ? (
          <button
            type="button"
            aria-label={`移除附件 ${attachment.name}`}
            title="移除附件"
            onPointerDown={stop_pointer}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={handle_remove}
            className={cn(
              "absolute right-1 top-1 z-20 inline-flex size-[18px] items-center justify-center rounded-full",
              "bg-fg/78 text-white shadow-[0_1px_3px_rgba(16,24,40,0.3)] backdrop-blur-sm",
              "transition-[background-color,transform] duration-[var(--duration-instant)]",
              "hover:bg-danger active:scale-90 fine:active:scale-90",
            )}
          >
            <X size={11} strokeWidth={2.6} />
          </button>
        ) : null}
      </div>

      <span
        title={attachment.name}
        className={cn(
          "w-full truncate px-0.5 text-center text-[10.5px] leading-4",
          variant === "message" ? "text-fg-soft" : "text-fg-soft/90",
        )}
      >
        {attachment.name}
      </span>
    </div>
  );
}

/** 单击延迟：给双击留出判定窗口，避免预览时顺手插入一次提及。 */
const MENTION_CLICK_DELAY_MS = 260;
/** 悬停提示出现前的停顿，与通用 Tooltip 保持一致。 */
const HOVER_HINT_DELAY_MS = 220;

type HintAlign = "center" | "start" | "end";

export interface ComposerAttachmentCardProps {
  attachment: AttachmentDisplayLike;
  pending?: boolean;
  tooltip_align?: HintAlign;
  on_remove: () => void;
  on_mention: () => void;
  on_preview: () => void;
}

/**
 * 输入框里的附件卡片：hover 提示、单击提及（延迟到双击判定之后）、双击预览、右上角删除。
 * 鼠标按下时拦住焦点转移，保证编辑区当前光标/选区不丢。
 */
export function ComposerAttachmentCard({
  attachment,
  pending = false,
  tooltip_align = "center",
  on_remove,
  on_mention,
  on_preview,
}: ComposerAttachmentCardProps) {
  const click_timer_ref = useRef<number | null>(null);
  const hint_timer_ref = useRef<number | null>(null);
  const trigger_ref = useRef<HTMLSpanElement | null>(null);
  const [hint_anchor, setHintAnchor] = useState<{
    left: number;
    top: number;
    width: number;
  } | null>(null);

  function clear_click_timer(): void {
    if (click_timer_ref.current !== null) {
      window.clearTimeout(click_timer_ref.current);
      click_timer_ref.current = null;
    }
  }

  function clear_hint_timer(): void {
    if (hint_timer_ref.current !== null) {
      window.clearTimeout(hint_timer_ref.current);
      hint_timer_ref.current = null;
    }
  }

  function hide_hint(): void {
    clear_hint_timer();
    setHintAnchor(null);
  }

  useEffect(
    () => () => {
      clear_click_timer();
      clear_hint_timer();
    },
    [],
  );

  function handle_pointer_enter(event: PointerEvent<HTMLSpanElement>): void {
    if (event.pointerType !== "mouse") {
      return;
    }
    clear_hint_timer();
    hint_timer_ref.current = window.setTimeout(() => {
      hint_timer_ref.current = null;
      const trigger = trigger_ref.current;
      if (!trigger) {
        return;
      }
      const rect = trigger.getBoundingClientRect();
      setHintAnchor({ left: rect.left, top: rect.top, width: rect.width });
    }, HOVER_HINT_DELAY_MS);
  }

  function handle_click(event: MouseEvent<HTMLSpanElement>): void {
    if (pending || (event.target as HTMLElement | null)?.closest("button")) {
      return;
    }
    hide_hint();
    if (event.detail >= 2) {
      clear_click_timer();
      return;
    }
    clear_click_timer();
    click_timer_ref.current = window.setTimeout(() => {
      click_timer_ref.current = null;
      on_mention();
    }, MENTION_CLICK_DELAY_MS);
  }

  function handle_double_click(event: MouseEvent<HTMLSpanElement>): void {
    if ((event.target as HTMLElement | null)?.closest("button")) {
      return;
    }
    event.preventDefault();
    clear_click_timer();
    if (!pending) {
      on_preview();
    }
  }

  const hint_label = pending
    ? "正在解析文件…"
    : "单击提及这个文件，双击预览或者打开这个文件。";
  const hint_transform =
    tooltip_align === "start"
      ? "translate(0, -100%)"
      : tooltip_align === "end"
        ? "translate(-100%, -100%)"
        : "translate(-50%, -100%)";
  const hint_left =
    hint_anchor === null
      ? 0
      : tooltip_align === "start"
        ? hint_anchor.left
        : tooltip_align === "end"
          ? hint_anchor.left + hint_anchor.width
          : hint_anchor.left + hint_anchor.width / 2;

  return (
    <>
      <span className="inline-flex shrink-0">
        <span
          ref={trigger_ref}
          data-composer-attachment=""
          className="inline-flex shrink-0"
          onPointerEnter={handle_pointer_enter}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse") {
              hide_hint();
            }
          }}
          onMouseDown={(event) => {
            if ((event.target as HTMLElement | null)?.closest("button")) {
              return;
            }
            // 保住编辑区光标：单击/双击卡片都不应把焦点移到卡片上。
            event.preventDefault();
          }}
          onClick={handle_click}
          onDoubleClick={handle_double_click}
        >
          <AttachmentTile
            attachment={attachment}
            variant="composer"
            pending={pending}
            on_remove={on_remove}
            className="cursor-pointer"
          />
        </span>
      </span>

      {hint_anchor ? (
        <OverlayPortal>
          <div
            role="tooltip"
            className="pointer-events-none fixed z-[110] fade-rise"
            style={{
              left: hint_left,
              top: hint_anchor.top - 8,
              transform: hint_transform,
            }}
          >
            <div className="relative rounded-control bg-surface px-2.5 py-1.5 text-[12.5px] font-medium leading-none whitespace-nowrap text-fg shadow-float">
              {hint_label}
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -bottom-1 size-2.5 rotate-45 rounded-[2px] bg-surface",
                  tooltip_align === "start"
                    ? "left-[13px]"
                    : tooltip_align === "end"
                      ? "right-[13px]"
                      : "left-1/2 -translate-x-1/2",
                )}
              />
            </div>
          </div>
        </OverlayPortal>
      ) : null}
    </>
  );
}

export interface FullscreenPreviewState {
  name: string;
  url: string;
}

/** 图片全屏预览：黑底、contain、Esc / 点遮罩 / 右上角关闭。 */
export function AttachmentFullscreenPreview({
  preview,
  on_close,
}: {
  preview: FullscreenPreviewState | null;
  on_close: () => void;
}) {
  const is_open = preview !== null;
  useScrollLock(is_open);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [preview?.url]);

  useEffect(() => {
    if (!is_open) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        on_close();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [is_open, on_close]);

  if (!preview) {
    return null;
  }

  return (
    <OverlayPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`预览 ${preview.name}`}
        className="fixed inset-0 z-[120] flex flex-col bg-[#0b0d12]/94 text-white fade-rise"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            on_close();
          }
        }}
      >
        <div className="flex h-14 shrink-0 items-center justify-between gap-3 px-4">
          <span className="min-w-0 truncate text-[13.5px] font-medium text-white/88">
            {preview.name}
          </span>
          <button
            type="button"
            aria-label="关闭预览"
            title="关闭预览 (Esc)"
            onClick={on_close}
            className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/18"
          >
            <X size={18} />
          </button>
        </div>
        <div
          className="flex min-h-0 flex-1 items-center justify-center px-4 pb-6 pt-2"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              on_close();
            }
          }}
        >
          {failed ? (
            <div className="rounded-card bg-white/10 px-4 py-3 text-[14px] text-white/80">
              图片加载失败，可能原文件已被移动或删除
            </div>
          ) : (
            <img
              src={preview.url}
              alt={preview.name}
              draggable={false}
              onError={() => setFailed(true)}
              className="max-h-full max-w-full select-none rounded-[10px] object-contain shadow-[0_20px_60px_rgba(0,0,0,0.45)]"
            />
          )}
        </div>
      </div>
    </OverlayPortal>
  );
}
