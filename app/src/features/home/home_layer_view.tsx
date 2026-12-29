import { useCallback, useEffect, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { PanelLeft, SquarePen } from "lucide-react";
import { useChatStore } from "@/stores/chat_store";
import { useSessionStore } from "@/stores/session_store";
import { Button } from "@/ui/primitives/button";
import { useAppStore } from "@/stores/app_store";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { usePageChrome } from "@/app/shell/page_chrome";
import { MessageList, type MessageListHistoryLayer } from "@/features/chat/message_list";
import { useHistoryStore } from "@/features/history/history_store";
import type { LayerCommitDetail } from "@/ui/primitives/elastic_scroll";
import { enter_history_layer } from "./proactive_layer_nav";
import { useProactiveLayerStore } from "./proactive_layer_store";
import { markConversationTarget, requestFreshNewSession } from "./chat_target_store";
import { ProactiveHomeView } from "./proactive_home_view";

/**
 * /chat 首页内容分流：
 * - 有当前会话（刚发完首句、从侧边栏点进、或从其他页面点「聊天」回来）→ 当前会话视图；
 * - 无当前会话（显式点了「新建会话」或冷启动）→ 原主动服务空白首页。
 */
export function HomeLayerView() {
  const conversation_id = useChatStore((state) => state.conversation_id);
  if (!conversation_id) {
    return <ProactiveHomeView />;
  }
  return <HomeConversationView key={conversation_id} conversation_id={conversation_id} />;
}

function HomeConversationView({ conversation_id }: { conversation_id: string }) {
  const navigate = useNavigate();
  const is_narrow = useIsNarrow();
  const openSessionDrawer = useAppStore((state) => state.openSessionDrawer);
  const conversation = useChatStore((state) => state.conversation);
  const is_loading = useChatStore((state) => state.is_loading);
  const last_error = useChatStore((state) => state.last_error);
  const model_selection = useProactiveLayerStore((state) => state.model_selection);
  const listed_title = useSessionStore(
    (state) =>
      state.conversations.find((item) => item.id === conversation_id)?.title,
  );
  const title =
    listed_title ?? conversation?.title ?? (is_loading ? "加载中…" : "当前会话");

  useEffect(() => {
    markConversationTarget(conversation_id);
  }, [conversation_id]);

  const on_commit = useCallback(
    (detail: LayerCommitDetail) => {
      const target = useChatStore.getState().conversation_id;
      if (target) {
        useHistoryStore.getState().set_bound_conversation(target);
      }
      enter_history_layer(navigate, {
        trigger: detail.trigger,
        offset_px: detail.offset_px,
        velocity_px_ms: detail.velocity_px_ms,
        push_up: true,
      });
    },
    [navigate],
  );

  const history_layer = useMemo<MessageListHistoryLayer>(() => ({ on_commit }), [on_commit]);

  function handleNewSession(): void {
    requestFreshNewSession();
    navigate("/chat");
  }

  usePageChrome({
    header: {
      titleAlign: is_narrow ? "center" : "left",
      leftActions: is_narrow
        ? [
            {
              id: "session-drawer",
              label: "会话历史",
              icon: <PanelLeft size={19} />,
              variant: "circle",
              onClick: openSessionDrawer,
            },
          ]
        : [],
      title: <span className="truncate">{title}</span>,
      badge: conversation?.isTemp ? (
        <span className="shrink-0 rounded-pill bg-accent-soft px-2 text-[11px] leading-5 text-accent">
          临时
        </span>
      ) : undefined,
      rightActions: [
        {
          id: "new-session",
          label: "新建会话",
          icon: <SquarePen size={18} />,
          variant: "circle",
          onClick: handleNewSession,
        },
      ],
    },
    tabBar: { visible: true, scrim: false },
  });

  if (!is_loading && !conversation && last_error) {
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 px-6 pt-[var(--page-header-offset)] text-center">
        <p className="text-[15px] font-medium text-fg">会话加载失败或已被删除</p>
        <p className="text-[13px] text-muted">{last_error}</p>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void useChatStore.getState().loadConversation(conversation_id)}
          >
            重试
          </Button>
          <Button variant="primary" size="sm" onClick={handleNewSession}>
            新建会话
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <MessageList model_selection={model_selection} history_layer={history_layer} />
    </div>
  );
}
