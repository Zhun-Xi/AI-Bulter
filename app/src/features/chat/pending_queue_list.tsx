import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationAttachment } from "@/types/domain";
import type { QueuedChatMessage } from "@/stores/chat_store";
import { cn } from "@/shared/lib/cn";
import {
  AttachmentFullscreenPreview,
  AttachmentTile,
  type FullscreenPreviewState,
} from "./attachment_tile";
import {
  flight_attachment_kind,
  is_image_attachment,
  resolve_attachment_preview_url,
  sort_attachments,
} from "./attachment_model";
import { AnimatedBubble } from "./animated_bubble";
import {
  cancel_message_flight,
  claim_pending_message_flight,
  get_message_flight_snapshot,
  subscribe_message_flight,
} from "./message_flight";
import { useAppStore } from "@/stores/app_store";

export interface PendingQueueListProps {
  items: readonly QueuedChatMessage[];
  conversation_id: string | null;
}

/**
 * 「待发送」队列：位于当前消息流最底部（AI 本轮状态/输出之下），靠右排列。
 *
 * - 多条之间保持 6px 紧凑间距，最后一条下方只放一枚右对齐的「待发送」小标签；
 * - 入队飞行认领期间用 `visibility: hidden` 隐藏真实气泡但保留占位，落地后无缝显形；
 * - 批量转正时 `promoting` 气泡在原地把背景/文字过渡为正式用户气泡色，「待发送」标签淡出，
 *   随后由快照原子替换为真实用户节点并做纯 transform FLIP 上移。
 */
export const PendingQueueList = memo(function PendingQueueList({
  items,
  conversation_id,
}: PendingQueueListProps) {
  if (items.length === 0) {
    return null;
  }
  const all_promoting = items.every((item) => item.promoting);
  return (
    <section
      aria-label="待发送消息"
      data-pending-queue=""
      className="flex flex-col gap-1.5"
    >
      {items.map((item) => (
        <PendingQueueBubble key={item.id} item={item} conversation_id={conversation_id} />
      ))}
      <div
        data-pending-caption=""
        aria-hidden={all_promoting}
        className={cn(
          "flex justify-end pr-1 text-[12px] leading-4 text-muted",
          "transition-opacity duration-200 ease-[var(--ease-out)] motion-reduce:transition-none",
        )}
        style={{ opacity: all_promoting ? 0 : 1 }}
      >
        <span className="pending-caption-enter">待发送</span>
      </div>
    </section>
  );
});

const PendingQueueBubble = memo(function PendingQueueBubble({
  item,
  conversation_id,
}: {
  item: QueuedChatMessage;
  conversation_id: string | null;
}) {
  const [is_flight_target, setFlightTarget] = useState(false);
  const [preview, setPreview] = useState<FullscreenPreviewState | null>(null);
  const item_ref = useRef(item);
  item_ref.current = item;
  const pushToast = useAppStore((state) => state.pushToast);

  useLayoutEffect(() => {
    const current = item_ref.current;
    const claimed = claim_pending_message_flight({
      node_id: current.id,
      conversation_id,
      content: current.content,
      attachments: sort_attachments(current.attachments).map((attachment) => ({
        name: attachment.name,
        kind: flight_attachment_kind(attachment),
        image_count: attachment.images?.length ?? 0,
        preview_url: resolve_attachment_preview_url(attachment),
      })),
      created_at: current.created_at,
    });
    if (claimed) {
      setFlightTarget(true);
    }
  }, [item.id, conversation_id]);

  useEffect(() => {
    if (!is_flight_target) {
      return;
    }
    const sync = (): void => {
      const flight = get_message_flight_snapshot();
      if (!flight || flight.target_node_id !== item.id) {
        setFlightTarget(false);
      }
    };
    sync();
    const unsubscribe = subscribe_message_flight(sync);
    const fallback_timer = window.setTimeout(() => {
      const flight = get_message_flight_snapshot();
      if (flight && flight.target_node_id === item.id) {
        cancel_message_flight(flight.id);
      }
      setFlightTarget(false);
    }, 5000);
    return () => {
      unsubscribe();
      window.clearTimeout(fallback_timer);
    };
  }, [is_flight_target, item.id]);

  const attachments = useMemo(() => sort_attachments(item.attachments), [item.attachments]);

  function previewAttachment(attachment: ConversationAttachment): void {
    if (!is_image_attachment(attachment)) {
      return;
    }
    const url = resolve_attachment_preview_url(attachment);
    if (!url) {
      pushToast("图片预览不可用，可能原文件已被移动或删除", "error");
      return;
    }
    setPreview({ name: attachment.name, url });
  }

  return (
    <div className="flex w-full justify-end">
      <div
        data-flight-node-id={item.id}
        data-queued-bubble-id={item.id}
        data-promoting={item.promoting ? "true" : "false"}
        style={is_flight_target ? { visibility: "hidden" } : undefined}
        className="flex w-full min-w-0 max-w-full flex-col items-end gap-2 md:max-w-[680px]"
      >
        {attachments.length > 0 ? (
          <div className="flex max-w-full flex-wrap justify-end gap-2">
            {attachments.map((attachment, index) => (
              <AttachmentTile
                key={`${attachment.name}-${index}`}
                attachment={attachment}
                data-flight-attachment={index}
                onDoubleClick={() => previewAttachment(attachment)}
                className={cn(is_image_attachment(attachment) && "cursor-zoom-in")}
              />
            ))}
          </div>
        ) : null}
        {item.content ? (
          <AnimatedBubble
            data-flight-bubble=""
            align="end"
            clip_radius="22px 22px 8px 22px"
            className={cn(
              "rounded-[22px] rounded-br-[8px]",
              "transition-[background-color,color] duration-300 ease-[var(--ease-in-out)] motion-reduce:transition-none",
              "after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:shadow-[inset_0_0_0_0.5px_var(--color-line)] after:transition-opacity after:duration-300 after:ease-[var(--ease-in-out)] motion-reduce:after:transition-none",
              item.promoting
                ? "bg-bubble-user text-bubble-user-fg after:opacity-0"
                : "bg-bubble-pending text-bubble-pending-fg after:opacity-100",
            )}
            inner_class_name="px-4 py-2.5 text-[15px] leading-[1.7]"
          >
            <p className="whitespace-pre-wrap break-words">{item.content}</p>
          </AnimatedBubble>
        ) : null}
      </div>
      <AttachmentFullscreenPreview preview={preview} on_close={() => setPreview(null)} />
    </div>
  );
});
