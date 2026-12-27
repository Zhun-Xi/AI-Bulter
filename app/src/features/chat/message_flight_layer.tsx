import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useChatStore } from "@/stores/chat_store";
import { AttachmentTile } from "./attachment_tile";
import {
  cancel_message_flight,
  finish_message_flight,
  set_message_flight_phase,
  useMessageFlight,
  type MessageFlight,
} from "./message_flight";
import {
  FLIGHT_DURATION_MS,
  flight_position,
  is_rect_in_viewport,
  rects_close,
  type FlightPoint,
  type FlightRect,
} from "./message_flight_math";

/** 等待目标节点出现的最长时间；超时取消，避免幽灵长期悬停。 */
const WAIT_TIMEOUT_MS = 2600;
/** 目标已认领但 DOM 一直找不到的宽限时间。 */
const TARGET_MISSING_GRACE_MS = 500;
/** 目标暂时在视口外（等待贴底滚动/层切换落位）的宽限时间；略长于平滑贴底的前半段。 */
const OFFSCREEN_GRACE_MS = 900;
/** 落地后目标矩形连续稳定多少帧才撤掉克隆体，避免目标仍在移动时出现跳变。 */
const TARGET_STABLE_FRAMES = 2;
/** 文本气泡最大宽度：与消息列一致（桌面 680px，窄屏左右各留 12px）。 */
const GHOST_MAX_WIDTH = "min(680px, calc(100vw - 24px))";

interface TargetMeasurement {
  bubble: FlightRect | null;
  attachments: FlightRect[];
}

function to_rect(rect: DOMRect): FlightRect {
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function find_target_column(node_id: string): HTMLElement | null {
  const selector = `[data-flight-node-id="${CSS.escape(node_id)}"]`;
  const candidates = document.querySelectorAll<HTMLElement>(selector);
  for (const candidate of candidates) {
    // 切层时旧层仍挂在 DOM 里淡出（inert + aria-hidden），不能把旧层节点当目标。
    if (candidate.closest("[inert], [aria-hidden='true']")) {
      continue;
    }
    const rect = candidate.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return candidate;
    }
  }
  return null;
}

function measure_target(column: HTMLElement): TargetMeasurement {
  // 优先读显式 `data-flight-bubble` 标记，兼容带内嵌测量层的待发送气泡；普通用户气泡回退 `.animated-bubble-outer`。
  const bubble_el =
    column.querySelector<HTMLElement>("[data-flight-bubble]") ??
    column.querySelector<HTMLElement>(".animated-bubble-outer");
  const bubble = bubble_el ? to_rect(bubble_el.getBoundingClientRect()) : null;
  const chip_els = Array.from(
    column.querySelectorAll<HTMLElement>("[data-flight-attachment]"),
  ).sort(
    (a, b) =>
      Number(a.dataset.flightAttachment ?? 0) - Number(b.dataset.flightAttachment ?? 0),
  );
  return {
    bubble,
    attachments: chip_els.map((el) => to_rect(el.getBoundingClientRect())),
  };
}

function target_anchor(target: TargetMeasurement): FlightRect | null {
  return target.bubble ?? target.attachments[0] ?? null;
}

/** 附件行在气泡上方：要等附件行和气泡都进入视口再起飞，避免克隆体飞向视口外。 */
function target_fully_visible(target: TargetMeasurement): boolean {
  const rects = [target.bubble, ...target.attachments].filter(
    (rect): rect is FlightRect => rect !== null,
  );
  return (
    rects.length > 0 &&
    rects.every((rect) => is_rect_in_viewport(rect, window.innerWidth, window.innerHeight))
  );
}

function target_matches(previous: TargetMeasurement | null, next: TargetMeasurement): boolean {
  if (!previous) {
    return false;
  }
  if (!rects_close(previous.bubble, next.bubble)) {
    return false;
  }
  if (previous.attachments.length !== next.attachments.length) {
    return false;
  }
  return previous.attachments.every((rect, index) =>
    rects_close(rect, next.attachments[index]),
  );
}

/**
 * 全局消息飞行层：挂在路由之上、portal 到 body，首页 → 历史切层时不会被卸载。
 * 只渲染 fixed 定位的克隆体，不参与消息列表布局，避免和贴底滚动抢时序。
 */
export function MessageFlightLayer() {
  const flight = useMessageFlight();
  if (!flight) {
    return null;
  }
  return createPortal(<FlightGhost key={flight.id} flight={flight} />, document.body);
}

function FlightGhost({ flight }: { flight: MessageFlight }) {
  const flight_ref = useRef(flight);
  flight_ref.current = flight;
  const text_ref = useRef<HTMLDivElement | null>(null);
  const chip_refs = useRef<Array<HTMLDivElement | null>>([]);

  useEffect(() => {
    let raf_id = 0;
    let disposed = false;
    const mounted_at = performance.now();
    let phase: "waiting" | "flying" = "waiting";
    let flight_started_at = 0;
    let from_text: FlightPoint | null = null;
    let from_chips: FlightPoint[] = [];
    let last_target: TargetMeasurement | null = null;
    let stable_frames = 0;
    let target_missing_since: number | null = null;
    let offscreen_since: number | null = null;
    let cached_column: HTMLElement | null = null;
    let cached_column_node_id: string | null = null;

    function apply_positions(target: TargetMeasurement, progress: number): void {
      // 中段轻微上浮：起止 scale 为 1，中途 1.02，落地与真实气泡完全对齐。
      const lift = 1 + 0.02 * Math.sin(Math.PI * progress);
      const text_el = text_ref.current;
      if (text_el) {
        const to = target.bubble;
        const from = from_text;
        if (to && from) {
          const position = flight_position(from, { x: to.left, y: to.top }, progress);
          text_el.style.transform = `translate3d(${position.x.toFixed(2)}px, ${position.y.toFixed(2)}px, 0) scale(${lift.toFixed(4)})`;
          text_el.style.opacity = "1";
        } else if (to) {
          text_el.style.transform = `translate3d(${to.left.toFixed(2)}px, ${to.top.toFixed(2)}px, 0)`;
          text_el.style.opacity = "1";
        } else {
          text_el.style.opacity = String(Math.max(0, 1 - progress));
        }
      }
      const chips = chip_refs.current;
      for (let index = 0; index < chips.length; index += 1) {
        const chip = chips[index];
        if (!chip) {
          continue;
        }
        const to = target.attachments[index];
        const from = from_chips[index];
        if (to && from) {
          const position = flight_position(from, { x: to.left, y: to.top }, progress);
          chip.style.transform = `translate3d(${position.x.toFixed(2)}px, ${position.y.toFixed(2)}px, 0) scale(${lift.toFixed(4)})`;
          chip.style.opacity = "1";
        } else if (to) {
          chip.style.transform = `translate3d(${to.left.toFixed(2)}px, ${to.top.toFixed(2)}px, 0)`;
          chip.style.opacity = "1";
        } else {
          chip.style.opacity = String(Math.max(0, 1 - progress));
        }
      }
    }

    function tick(now: number): void {
      if (disposed) {
        return;
      }
      const current = flight_ref.current;
      if (!current) {
        return;
      }
      try {
        step(current, now);
      } catch {
        // 任何运行时异常都必须收掉飞行并恢复真实气泡，不能让幽灵卡在输入框、真实气泡永久隐藏。
        cancel_message_flight(current.id);
      }
    }

    function step(current: MessageFlight, now: number): void {
      if (phase === "waiting" && now - mounted_at > WAIT_TIMEOUT_MS) {
        cancel_message_flight(current.id);
        return;
      }

      const target_node_id = current.target_node_id;
      if (!target_node_id) {
        raf_id = requestAnimationFrame(tick);
        return;
      }

      // 用户切走会话：目标不会在当前视图出现，立即取消。
      if (
        current.conversation_id !== null &&
        useChatStore.getState().conversation_id !== current.conversation_id
      ) {
        cancel_message_flight(current.id);
        return;
      }

      let column: HTMLElement | null = null;
      if (
        cached_column &&
        cached_column_node_id === target_node_id &&
        cached_column.isConnected &&
        !cached_column.closest("[inert], [aria-hidden='true']")
      ) {
        column = cached_column;
      } else {
        column = find_target_column(target_node_id);
        cached_column = column;
        cached_column_node_id = column ? target_node_id : null;
      }
      if (!column) {
        if (target_missing_since === null) {
          target_missing_since = now;
        }
        if (now - target_missing_since > TARGET_MISSING_GRACE_MS) {
          cancel_message_flight(current.id);
          return;
        }
        raf_id = requestAnimationFrame(tick);
        return;
      }
      target_missing_since = null;

      const target = measure_target(column);
      const anchor = target_anchor(target);
      if (!anchor || !target_fully_visible(target)) {
        // 目标暂时在视口外（贴底滚动/层切换尚未落位）：宽限等待，持续不可见再取消。
        if (offscreen_since === null) {
          offscreen_since = now;
        }
        if (now - offscreen_since > OFFSCREEN_GRACE_MS) {
          cancel_message_flight(current.id);
          return;
        }
        raf_id = requestAnimationFrame(tick);
        return;
      }
      offscreen_since = null;

      if (phase === "waiting") {
        // 目标一出现就起飞；飞行期间每帧重测目标矩形，贴底滚动/层切换中的位移由克隆体跟随。
        phase = "flying";
        flight_started_at = now;
        from_text = current.source.text;
        from_chips = current.source.attachments;
        set_message_flight_phase(current.id, "flying");
      }

      const progress = Math.min(
        1,
        Math.max(0, (now - flight_started_at) / FLIGHT_DURATION_MS),
      );
      apply_positions(target, progress);
      if (progress >= 1) {
        // 落地后若目标仍在移动（层切换/流式撑高），克隆体先贴住目标，稳定后再撤掉。
        if (target_matches(last_target, target)) {
          stable_frames += 1;
        } else {
          stable_frames = 0;
          last_target = target;
        }
        if (stable_frames >= TARGET_STABLE_FRAMES) {
          finish_message_flight(current.id);
          return;
        }
      }
      raf_id = requestAnimationFrame(tick);
    }

    raf_id = requestAnimationFrame(tick);
    return () => {
      disposed = true;
      cancelAnimationFrame(raf_id);
    };
  }, [flight.id]);

  const is_flying = flight.phase === "flying";
  const is_pending = flight.variant === "pending";

  return (
    <div
      className="pointer-events-none fixed inset-0 z-40 overflow-hidden"
      aria-hidden="true"
    >
      {flight.content ? (
        <div
          ref={text_ref}
          className="absolute left-0 top-0 w-fit px-4 py-2.5 text-[15px] leading-[1.7] will-change-transform"
          style={{
            maxWidth: GHOST_MAX_WIDTH,
            transform: flight.source.text
              ? `translate3d(${flight.source.text.x}px, ${flight.source.text.y}px, 0)`
              : "translate3d(-9999px, -9999px, 0)",
            // 起始态：输入框原色文字 + 透明底 + 大圆角；
            // 结束态：sent 飞入深色正式用户气泡，pending 飞入浅色半透明待发送气泡。
            backgroundColor: is_flying
              ? is_pending
                ? "var(--color-bubble-pending)"
                : "var(--color-bubble-user)"
              : "transparent",
            color: is_flying
              ? is_pending
                ? "var(--color-bubble-pending-fg)"
                : "var(--color-bubble-user-fg)"
              : "var(--color-fg)",
            borderRadius: is_flying ? "22px 22px 8px 22px" : "28px",
            transition: [
              `background-color ${FLIGHT_DURATION_MS}ms var(--ease-in-out)`,
              `color ${FLIGHT_DURATION_MS}ms var(--ease-in-out)`,
              `border-radius ${FLIGHT_DURATION_MS}ms var(--ease-in-out)`,
            ].join(", "),
          }}
        >
          {is_pending ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-[inherit] shadow-[inset_0_0_0_0.5px_var(--color-line)]"
              style={{
                opacity: is_flying ? 1 : 0,
                transition: `opacity ${FLIGHT_DURATION_MS}ms var(--ease-in-out)`,
              }}
            />
          ) : null}
          <p className="whitespace-pre-wrap break-words">{flight.content}</p>
        </div>
      ) : null}
      {flight.attachments.map((attachment, index) => {
        const point = flight.source.attachments[index];
        return (
          <div
            key={`${attachment.name}-${index}`}
            ref={(element) => {
              chip_refs.current[index] = element;
            }}
            className="absolute left-0 top-0 will-change-transform"
            style={{
              transform: point
                ? `translate3d(${point.x}px, ${point.y}px, 0)`
                : "translate3d(-9999px, -9999px, 0)",
            }}
          >
            <AttachmentTile
              attachment={{
                name: attachment.name,
                kind: attachment.kind === "image" ? "image" : "text",
                previewUrl: attachment.preview_url ?? null,
              }}
              variant="flight"
            />
          </div>
        );
      })}
    </div>
  );
}
