/**
 * 话题防抖窗口纯函数自检脚本（不依赖第三方测试库）。
 *
 * 运行方式：
 *   node app/src/shared/lib/topic_continuity.test.ts
 */

import type { ConversationSummary } from "../../types/domain.ts";
import {
  TOPIC_CONTINUITY_GAP_MS,
  findContinuableTopicConversation,
  isWithinTopicContinuityWindow,
} from "./topic_continuity.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`断言失败：${message}`);
  }
}

function summary(
  id: string,
  last_message_at: number,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    title: id,
    isPinned: false,
    isTemp: false,
    preview: "",
    hasMessages: true,
    lastMessageAt: last_message_at,
    createdAt: last_message_at,
    updatedAt: last_message_at,
    folderId: null,
    ...overrides,
  };
}

const now = 1_000_000_000;
assert(TOPIC_CONTINUITY_GAP_MS === 20 * 60 * 1000, "防抖窗口应为 20 分钟");

// 1. 窗口边界：差 1ms 仍沿用，恰好 20 分钟切新话题。
{
  assert(
    isWithinTopicContinuityWindow(now - TOPIC_CONTINUITY_GAP_MS + 1, now),
    "不足 20 分钟应视为同一话题",
  );
  assert(
    !isWithinTopicContinuityWindow(now - TOPIC_CONTINUITY_GAP_MS, now),
    "恰好 20 分钟应视为新话题",
  );
  assert(
    !isWithinTopicContinuityWindow(now - TOPIC_CONTINUITY_GAP_MS - 1, now),
    "超过 20 分钟应视为新话题",
  );
}

// 2. 取最近一条有消息的普通会话；临时会话、空会话不参与。
{
  const picked = findContinuableTopicConversation(
    [
      summary("older", now - 5 * 60 * 1000),
      summary("latest", now - 2 * 60 * 1000),
      summary("temp", now - 1000, { isTemp: true }),
      summary("empty", now - 500, { hasMessages: false }),
    ],
    now,
  );
  assert(picked?.id === "latest", "应沿用最近一条普通会话");
}

// 3. 文件夹/置顶中的会话仍可沿用；最近会话超时则不再沿用。
{
  const picked = findContinuableTopicConversation(
    [
      summary("folder", now - 3 * 60 * 1000, { folderId: "f1", isPinned: true }),
      summary("stale", now - TOPIC_CONTINUITY_GAP_MS),
    ],
    now,
  );
  assert(picked?.id === "folder", "文件夹/置顶会话仍应参与挑选");
  assert(
    findContinuableTopicConversation(
      [summary("stale", now - TOPIC_CONTINUITY_GAP_MS)],
      now,
    ) === null,
    "最近会话超过 20 分钟应返回 null",
  );
}

// 4. 没有任何会话时返回 null。
{
  assert(findContinuableTopicConversation([], now) === null, "空列表应返回 null");
}
