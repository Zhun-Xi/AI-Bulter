import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { AlertCircle, Menu } from "lucide-react";
import type { ModelConfigView } from "@/types/domain";
import { Button } from "@/shared/ui/button";
import { IconButton } from "@/shared/ui/icon_button";
import { EmptyState } from "@/shared/ui/empty_state";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { useComposeDraftStore } from "@/stores/compose_draft_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { useSessionStore } from "@/stores/session_store";
import { BranchTreeDialog } from "./branch_tree_dialog";
import { ChatComposer } from "./chat_composer";
import { ChatHeader } from "./chat_header";
import { createDemoToolCall } from "./demo_tool_call";
import { MessageList } from "./message_list";

const NO_MODEL_MESSAGE = "尚未配置可用的模型，请先在设置中完成模型配置。";

interface ComposerBindingProps {
  is_generating: boolean;
  is_demo_tool_enabled: boolean;
  on_toggle_demo_tool: (enabled: boolean) => void;
  on_stop: () => void;
  configs: ModelConfigView[];
  selected_config_id: string | null;
  on_select_config: (config_id: string) => void;
}

/** 对话页：空态主视觉、会话加载、模型选择与生成操作编排。 */
export function ChatPage() {
  const { conversationId } = useParams<{ conversationId: string }>();
  const navigate = useNavigate();

  const conversation = useChatStore((state) => state.conversation);
  const active_node_id = useChatStore((state) => state.active_node_id);
  const is_loading = useChatStore((state) => state.is_loading);
  const is_generating = useChatStore((state) => state.is_generating);
  const last_error = useChatStore((state) => state.last_error);
  const last_error_code = useChatStore((state) => state.last_error_code);
  const loadConversation = useChatStore((state) => state.loadConversation);
  const clearConversation = useChatStore((state) => state.clear);
  const sendMessage = useChatStore((state) => state.sendMessage);
  const stopGeneration = useChatStore((state) => state.stopGeneration);

  const configs = useModelConfigStore((state) => state.configs);
  const refreshModelConfigs = useModelConfigStore((state) => state.refresh);
  const createConversation = useSessionStore((state) => state.create);
  const createTempConversation = useSessionStore((state) => state.createTemp);
  const removeConversation = useSessionStore((state) => state.remove);
  const draft_text = useComposeDraftStore((state) => state.draft_text);
  const setDraftText = useComposeDraftStore((state) => state.setDraftText);
  const draft_mode = useComposeDraftStore((state) => state.draft_mode);
  const resetDraftMode = useComposeDraftStore((state) => state.resetDraftMode);

  const [selected_config_id, setSelectedConfigId] = useState<string | null>(null);
  const [is_demo_tool_enabled, setDemoToolEnabled] = useState(false);
  const [is_branch_tree_open, setBranchTreeOpen] = useState(false);

  useEffect(() => {
    void refreshModelConfigs();
  }, [refreshModelConfigs]);

  useEffect(() => {
    const selectConversation = useSessionStore.getState().select;
    if (!conversationId) {
      clearConversation();
      selectConversation(null);
      return;
    }
    selectConversation(conversationId);
    if (useChatStore.getState().conversation_id === conversationId) {
      return;
    }
    void (async () => {
      await loadConversation(conversationId);
      // 临时会话只存在内存，刷新或重启后必然找不到，温和退回新会话页。
      if (conversationId.startsWith("tmp_") && !useChatStore.getState().conversation) {
        selectConversation(null);
        useAppStore
          .getState()
          .pushToast("临时会话不会保存，已为你回到新会话页", "info");
        navigate("/chat", { replace: true });
      }
    })();
  }, [conversationId, loadConversation, clearConversation, navigate]);

  useEffect(() => {
    if (configs.length === 0) {
      setSelectedConfigId(null);
      return;
    }
    if (
      selected_config_id &&
      configs.some((config) => config.id === selected_config_id)
    ) {
      return;
    }
    const fallback = configs.find((config) => config.isDefault) ?? configs[0];
    setSelectedConfigId(fallback.id);
  }, [configs, selected_config_id]);

  const selected_config =
    configs.find((config) => config.id === selected_config_id) ?? null;
  const is_model_available = selected_config
    ? selected_config.hasApiKey
    : configs.some((config) => config.hasApiKey);
  const is_not_configured =
    last_error_code === "notConfigured" && !is_model_available;
  const has_messages = Boolean(active_node_id);

  // 有消息后退出新会话页的临时模式，下一次新建默认回到普通会话。
  useEffect(() => {
    if (conversationId && has_messages) {
      resetDraftMode();
    }
  }, [conversationId, has_messages, resetDraftMode]);

  const has_streaming_node = useChatStore((state) =>
    state.nodes.some((node) => node.status === "streaming"),
  );
  const refreshSnapshot = useChatStore((state) => state.refreshSnapshot);

  // 刷新后本地已失去流式事件通道：若后台任务仍在生成，轮询快照收尾，
  // 避免界面永远停在“生成中”；后台任务已结束时后端会在加载时修复节点状态。
  useEffect(() => {
    if (is_generating || !has_streaming_node) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshSnapshot();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [is_generating, has_streaming_node, refreshSnapshot]);

  const composer_binding: ComposerBindingProps = {
    is_generating,
    is_demo_tool_enabled,
    on_toggle_demo_tool: setDemoToolEnabled,
    on_stop: () => void stopGeneration(),
    configs,
    selected_config_id,
    on_select_config: setSelectedConfigId,
  };

  async function handleSend(content: string): Promise<boolean> {
    return sendMessage(content, {
      modelConfigId: selected_config_id,
      demoToolCall: is_demo_tool_enabled ? createDemoToolCall() : null,
    });
  }

  async function handleStartConversation(content: string): Promise<boolean> {
    const should_create_temp = draft_mode === "temp";
    const summary = should_create_temp
      ? await createTempConversation()
      : await createConversation();
    if (!summary) {
      setDraftText(content);
      return false;
    }
    await loadConversation(summary.id);
    navigate(`/chat/${summary.id}`, { replace: true });
    const sent = await useChatStore.getState().sendMessage(content, {
      modelConfigId: selected_config_id,
      demoToolCall: is_demo_tool_enabled ? createDemoToolCall() : null,
    });
    // 首条消息没落库时（例如未配置模型），不留下空会话，回到新会话页并还原草稿。
    if (!sent && useChatStore.getState().nodes.length === 0) {
      await removeConversation(summary.id);
      setDraftText(content);
      navigate("/chat", { replace: true });
    }
    return sent;
  }

  if (!conversationId) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">
        <HeroTopBar />
        <ChatHero
          on_send={handleStartConversation}
          binding={composer_binding}
          draft_text={draft_text}
          on_draft_change={setDraftText}
          is_inverted={draft_mode === "temp"}
        />
      </div>
    );
  }

  const is_load_failed = !is_loading && !conversation && Boolean(last_error);

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {has_messages ? (
        <ChatHeader
          conversation={conversation}
          is_loading={is_loading}
          is_generating={is_generating}
          on_open_branch_tree={() => setBranchTreeOpen(true)}
          is_branch_tree_available={Boolean(conversation) && !is_loading}
        />
      ) : (
        <HeroTopBar />
      )}

      {conversation?.isTemp && has_messages ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-line/70 bg-canvas px-4 py-1.5 text-[11.5px] text-muted md:px-6">
          <span className="min-w-0 flex-1 truncate">
            临时会话不会保存，关闭应用后消失
          </span>
        </div>
      ) : null}

      {is_not_configured && has_messages ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-line/70 px-4 py-2 text-[12.5px] text-fg md:px-6">
          <AlertCircle size={14} className="shrink-0 text-danger" />
          <span className="min-w-0 flex-1">{last_error ?? NO_MODEL_MESSAGE}</span>
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-11"
            onClick={() => navigate("/settings/model")}
          >
            去配置
          </Button>
        </div>
      ) : null}

      {is_load_failed ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState
            icon={<AlertCircle size={22} />}
            title="加载会话失败"
            description={last_error ?? "请稍后重试。"}
            action={
              <Button
                variant="secondary"
                onClick={() => void loadConversation(conversationId)}
              >
                重试
              </Button>
            }
          />
        </div>
      ) : is_loading ? (
        <MessageList
          model_config_id={selected_config_id}
          is_demo_tool_enabled={is_demo_tool_enabled}
        />
      ) : !has_messages ? (
        <ChatHero
          on_send={handleSend}
          binding={composer_binding}
          is_inverted={Boolean(conversation?.isTemp)}
        />
      ) : (
        <>
          <MessageList
            model_config_id={selected_config_id}
            is_demo_tool_enabled={is_demo_tool_enabled}
          />
          <div
            className="shrink-0"
            style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
          >
            <div className="mx-auto w-full max-w-[780px] px-3 pb-3 pt-1 md:px-6 md:pb-5">
              <ChatComposer
                {...composer_binding}
                on_send={handleSend}
                is_inverted={Boolean(conversation?.isTemp)}
              />
            </div>
          </div>
        </>
      )}

      {is_branch_tree_open && conversation ? (
        <BranchTreeDialog on_close={() => setBranchTreeOpen(false)} />
      ) : null}
    </div>
  );
}

function HeroTopBar() {
  const openMobileDrawer = useAppStore((state) => state.openMobileDrawer);

  return (
    <div className="flex h-[52px] shrink-0 items-center px-3 md:hidden">
      <IconButton label="打开侧边栏" onClick={openMobileDrawer}>
        <Menu size={18} />
      </IconButton>
    </div>
  );
}

/** 空会话主视觉：居中标题 + 悬浮输入卡片 + 快捷指令。 */
function ChatHero({
  on_send,
  binding,
  draft_text,
  on_draft_change,
  is_inverted = false,
}: {
  on_send: (content: string) => boolean | Promise<boolean>;
  binding: ComposerBindingProps;
  draft_text?: string;
  on_draft_change?: (text: string) => void;
  is_inverted?: boolean;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 pb-12 pt-4 md:pb-20">
      <div className="fade-rise w-full max-w-[780px]">
        <div className="mb-8 text-center md:mb-10">
          <h1 className="text-[27px] font-medium leading-[1.25] tracking-[-0.03em] text-fg md:text-[32px]">
            记录点点滴滴
          </h1>
        </div>
        <ChatComposer
          {...binding}
          on_send={on_send}
          show_suggestions
          draft_text={draft_text}
          on_draft_change={on_draft_change}
          is_inverted={is_inverted}
        />
      </div>
    </div>
  );
}
