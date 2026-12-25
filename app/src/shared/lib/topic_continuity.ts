import type { ConversationSummary } from "@/types/domain";

/**
 * 话题防抖窗口：相邻消息间隔小于 20 分钟时沿用同一会话（同一话题）；
 * 达到或超过 20 分钟才视为新话题，创建新会话。
 */
export const TOPIC_CONTINUITY_GAP_MS = 20 * 60 * 1000;

/** 按最后一条消息时间判断是否仍在同一话题窗口内。 */
export function isWithinTopicContinuityWindow(
  last_message_at: number,
  now: number = Date.now(),
): boolean {
  return now - last_message_at < TOPIC_CONTINUITY_GAP_MS;
}

/**
 * 从全部会话中找可沿用的最近会话：
 * - 只看非临时、已有消息的会话（文件夹/置顶里的会话同样参与）；
 * - 取 `lastMessageAt` 最新的一条；
 * - 仅当它仍在 20 分钟窗口内时返回，否则返回 null（表示切新话题）。
 */
export function findContinuableTopicConversation(
  conversations: readonly ConversationSummary[],
  now: number = Date.now(),
): ConversationSummary | null {
  let latest: ConversationSummary | null = null;
  for (const conversation of conversations) {
    if (conversation.isTemp || !conversation.hasMessages) {
      continue;
    }
    if (!latest || conversation.lastMessageAt > latest.lastMessageAt) {
      latest = conversation;
    }
  }
  if (!latest || !isWithinTopicContinuityWindow(latest.lastMessageAt, now)) {
    return null;
  }
  return latest;
}
