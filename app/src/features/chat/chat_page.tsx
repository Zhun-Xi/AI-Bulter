import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { AlertCircle, ArrowUpRight, GitBranch, PanelLeft, SquarePen } from "lucide-react";
import type {
  ConversationAttachment,
  MemoryEmbeddingStatus,
  ModelConfigView,
} from "@/types/domain";
import { getMemoryEmbeddingStatus } from "@/api/memory_api";
import { describeEmbeddingProgress, progressPercent } from "@/shared/lib/embedding_progress";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { readModelEffort, writeModelEffort } from "@/shared/lib/model_effort_preference";
import { Button, CircleButton, IconButton } from "@/ui/primitives/button";
import { EmptyState } from "@/ui/primitives/feedback";
import { TextInput } from "@/ui/primitives/input";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { useComposeDraftStore } from "@/stores/compose_draft_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { useSessionStore } from "@/stores/session_store";
import { MobileTopBar } from "@/app/shell/mobile_shell";
import { BranchTreeDialog } from "./branch_tree_dialog";
import { ChatComposer } from "./chat_composer";
import { MessageList } from "./message_list";
import type { ChatModelSelection } from "./model_selector";

const NO_MODEL_MESSAGE = "尚未配置可用的模型，请先在设置中完成模型配置。";

/** 未发送的新会话页在内存里使用的选择键。 */
const NEW_CONVERSATION_KEY = "__new__";

/**
 * 会话级的模型与强度选择：仅内存态，不写库、不回写配置。
 * 键为会话 id；新会话页用固定键暂存，首条消息创建会话后迁移过去。
 */
const conversation_model_selections = new Map<string, ChatModelSelection>();

const EMPTY_MODEL_SELECTION: ChatModelSelection = {
  config_id: null,
  model: null,
  reasoning_effort: null,
};

interface ComposerBindingProps {
  is_generating: boolean;
  on_stop: () => void;
  configs: ModelConfigView[];
  selection: ChatModelSelection;
  on_selection_change: (selection: ChatModelSelection) => void;
  on_manage_configs: () => void;
}

/** 对话页：会话加载、模型选择与生成操作编排。 */
export function ChatPage() {
  const { conversationId } = useParams<{ conversationId: string }>();
  const navigate = useNavigate();
  const is_narrow = useIsNarrow();

  const conversation = useChatStore((state) => state.conversation);
  const chat_conversation_id = useChatStore((state) => state.conversation_id);
  const is_loading = useChatStore((state) => state.is_loading);
  const is_generating = useChatStore((state) => state.is_generating);
  const last_error = useChatStore((state) => state.last_error);
  const last_error_code = useChatStore((state) => state.last_error_code);
  const loadConversation = useChatStore((state) => state.loadConversation);
  const clearConversation = useChatStore((state) => state.clear);
  const sendMessage = useChatStore((state) => state.sendMessage);
  const stopGeneration = useChatStore((state) => state.stopGeneration);
  const syncActiveGenerations = useChatStore((state) => state.syncActiveGenerations);
  const refreshProcessSettings = useChatStore((state) => state.refreshProcessSettings);

  const configs = useModelConfigStore((state) => state.configs);
  const effective_config_id = useModelConfigStore((state) => state.effective_config_id);
  const is_configs_loading = useModelConfigStore((state) => state.is_loading);
  const refreshModelConfigs = useModelConfigStore((state) => state.refresh);
  const draft_text = useComposeDraftStore((state) => state.draft_text);
  const setDraftText = useComposeDraftStore((state) => state.setDraftText);
  const draft_mode = useComposeDraftStore((state) => state.draft_mode);
  const resetDraftMode = useComposeDraftStore((state) => state.resetDraftMode);
  const openSessionDrawer = useAppStore((state) => state.openSessionDrawer);

  const [model_selection, setModelSelection] = useState<ChatModelSelection>(EMPTY_MODEL_SELECTION);
  /** 当前选择归属的会话键；用户改动时按它写回内存表。 */
  const selection_key_ref = useRef(NEW_CONVERSATION_KEY);
  const [is_branch_tree_open, setBranchTreeOpen] = useState(false);
  const [is_rename_open, setRenameOpen] = useState(false);
  const [title_draft, setTitleDraft] = useState("");
  const [embedding_status, setEmbeddingStatus] = useState<MemoryEmbeddingStatus | null>(null);

  /** 用户主动改选择：写入当前会话记录，并把强度记为跨会话偏好。 */
  function commitSelection(next: ChatModelSelection): void {
    conversation_model_selections.set(selection_key_ref.current, next);
    // 每个模型记自己的档位：换到别的模型时读回它自己的上次选择。
    writeModelEffort(next.config_id, next.model, next.reasoning_effort);
    setModelSelection(next);
  }

  /**
   * effect 自动校准选择（配置回落、模型名归一）用：只更新界面与会话记录，
   * 不写跨会话偏好——否则配置被删空这类边缘情况会把用户记住的强度顺手抹掉。
   */
  function syncSelection(next: ChatModelSelection): void {
    conversation_model_selections.set(selection_key_ref.current, next);
    setModelSelection(next);
  }

  // 模型配置由 AppShell 在启动时统一拉取（用户可能先进记忆或日程页，
  // 等到进聊天页才拉会让首句发言多等一次配置读取）。这里只在配置还是空的
  // 时候补一次：覆盖「启动时那次请求失败、用户重进聊天页」的情况。
  useEffect(() => {
    void refreshProcessSettings();
  }, [refreshProcessSettings]);

  useEffect(() => {
    if (configs.length > 0 || is_configs_loading) {
      return;
    }
    void refreshModelConfigs();
  }, [configs.length, is_configs_loading, refreshModelConfigs]);

  useEffect(() => {
    const selectConversation = useSessionStore.getState().select;
    // 模型与强度按会话记忆：切到有记录的会话恢复记录，没有记录则回到配置默认。
    const selection_key = conversationId ?? NEW_CONVERSATION_KEY;
    selection_key_ref.current = selection_key;
    if (conversationId) {
      // 首条消息刚创建会话时，草稿页的选择还没迁移过来（迁移在下面的 effect 里做）：
      // 这里同时回退读草稿键，保证首条之后的会话沿用用户选好的模型与强度。
      const stored_selection =
        conversation_model_selections.get(selection_key) ??
        conversation_model_selections.get(NEW_CONVERSATION_KEY);
      setModelSelection(
        stored_selection
          ? { ...stored_selection }
          : // 没有记录的会话：模型交给下面的校准 effect 填，强度按该模型自己的偏好补。
            { ...EMPTY_MODEL_SELECTION, reasoning_effort: model_selection.reasoning_effort },
      );
    } else {
      // 新会话页：模型回到配置默认；强度先留空，由下面的校准 effect
      // 按「这个模型自己的上次选择」补齐（每个模型各记各的）。
      conversation_model_selections.delete(NEW_CONVERSATION_KEY);
      setModelSelection(EMPTY_MODEL_SELECTION);
    }
    // 切换会话时校准侧栏的生成标记，不依赖本地流是否还挂着。
    void syncActiveGenerations();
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
  }, [
    conversationId,
    loadConversation,
    clearConversation,
    navigate,
    syncActiveGenerations,
  ]);

  // 首条消息由后端创建会话，收到 started 回填 id 后再同步路由。
  // 必须读取执行时的 store 值：进入空白新会话页时，上一个 effect 刚清空会话，
  // 若沿用本次渲染闭包里的旧 id，会把刚打开的新会话页又推回旧会话。
  useEffect(() => {
    if (conversationId) {
      return;
    }
    const current_id = useChatStore.getState().conversation_id;
    if (current_id) {
      // 首条消息刚创建会话：把新会话页的选择迁移到该会话，再同步路由。
      const draft_selection = conversation_model_selections.get(NEW_CONVERSATION_KEY);
      if (draft_selection && !conversation_model_selections.has(current_id)) {
        conversation_model_selections.set(current_id, { ...draft_selection });
      }
      conversation_model_selections.delete(NEW_CONVERSATION_KEY);
      navigate(`/chat/${current_id}`, { replace: true });
    }
  }, [conversationId, chat_conversation_id, navigate]);

  useEffect(() => {
    if (!effective_config_id) {
      // 配置仍在加载时保留会话记忆，等加载完再判断是否需要回退。
      if (is_configs_loading) {
        return;
      }
      if (model_selection.config_id !== null || model_selection.model !== null) {
        syncSelection(EMPTY_MODEL_SELECTION);
      }
      return;
    }
    const active_config = configs.find((config) => config.id === model_selection.config_id);
    if (!active_config) {
      const fallback = configs.find((config) => config.id === effective_config_id) ?? configs[0];
      if (fallback) {
        syncSelection({
          config_id: fallback.id,
          model: fallback.model,
          // 换到另一个模型时读它自己的上次档位；没有记录就跟随该模型默认。
          reasoning_effort: readModelEffort(fallback.id, fallback.model),
        });
      }
      return;
    }
    if (!model_selection.model || !active_config.models.includes(model_selection.model)) {
      // 模型名需要归一（当前模型不在配置里）：换成主模型，并读它自己的档位。
      // 用户已手动选过档位、且新模型也支持该档位时保留，避免把刚点的选择冲掉。
      const next_model = active_config.model;
      const keep_effort = model_selection.reasoning_effort;
      syncSelection({
        ...model_selection,
        model: next_model,
        reasoning_effort: keep_effort ?? readModelEffort(active_config.id, next_model),
      });
    }
    // 依赖里故意不写 model_selection：本 effect 自己会 setState，
    // 把被它改写的对象放进依赖会形成「改 → 重跑 → 再改」的无限循环。
    // 用原始字段做依赖，既能跟上用户的选择，也不会自我触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    configs,
    effective_config_id,
    is_configs_loading,
    model_selection.config_id,
    model_selection.model,
    model_selection.reasoning_effort,
  ]);

  const selected_config =
    configs.find((config) => config.id === model_selection.config_id) ?? null;
  const is_model_available = selected_config
    ? selected_config.hasApiKey
    : configs.some((config) => config.hasApiKey);
  const is_not_configured = last_error_code === "notConfigured" && !is_model_available;
  // 是否已有消息由后端摘要统一判定，前端不再用 active_node_id 推导。
  const has_messages = Boolean(conversation?.hasMessages);

  // 有消息后退出新会话页的临时模式，下一次新建默认回到普通会话。
  useEffect(() => {
    if (conversationId && has_messages) {
      resetDraftMode();
    }
  }, [conversationId, has_messages, resetDraftMode]);

  const has_streaming_node = useChatStore((state) =>
    state.nodes.some((node) => node.status === "streaming"),
  );
  const is_stream_connected = useChatStore((state) => state.is_stream_connected);
  const refreshSnapshot = useChatStore((state) => state.refreshSnapshot);

  // 没有本地事件通道时靠轮询快照收尾：刷新后后台仍在生成（停止入口已恢复），
  // 或后台任务已结束但节点还没被修正，都不能停在「生成中」。
  useEffect(() => {
    if (is_stream_connected) {
      return;
    }
    if (!is_generating && !has_streaming_node) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshSnapshot();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [is_stream_connected, is_generating, has_streaming_node, refreshSnapshot]);

  // 仅在生成期间关心本地记忆模型：它可能阻塞首轮记忆检索，需要给用户进度反馈。
  useEffect(() => {
    if (!is_generating) {
      setEmbeddingStatus(null);
      return;
    }
    let is_cancelled = false;
    async function refreshEmbeddingStatus(): Promise<void> {
      try {
        const status = await getMemoryEmbeddingStatus();
        if (!is_cancelled) {
          setEmbeddingStatus(status);
        }
      } catch {
        // 查询失败不打扰聊天，静默保留上一次结果。
      }
    }
    void refreshEmbeddingStatus();
    const timer = window.setInterval(() => void refreshEmbeddingStatus(), 1000);
    return () => {
      is_cancelled = true;
      window.clearInterval(timer);
    };
  }, [is_generating]);

  const composer_binding: ComposerBindingProps = {
    is_generating,
    on_stop: () => void stopGeneration(),
    configs,
    selection: model_selection,
    on_selection_change: commitSelection,
    on_manage_configs: () => navigate("/settings/model"),
  };

  /** 发送时用的选择：为空时按当前配置同步补齐，保证首条与后续消息模型一致。 */
  function resolveSendSelection(): ChatModelSelection {
    if (model_selection.config_id && model_selection.model) {
      return model_selection;
    }
    const fallback =
      configs.find((config) => config.id === effective_config_id) ?? configs[0] ?? null;
    if (!fallback) {
      return model_selection;
    }
    return {
      config_id: fallback.id,
      model: model_selection.model ?? fallback.model,
      reasoning_effort: model_selection.reasoning_effort,
    };
  }

  async function handleSend(
    content: string,
    attachments: ConversationAttachment[],
  ): Promise<boolean> {
    const selection = resolveSendSelection();
    return sendMessage(content, {
      modelConfigId: selection.config_id,
      model: selection.model,
      reasoningEffort: selection.reasoning_effort,
      attachments,
    });
  }

  async function handleStartConversation(
    content: string,
    attachments: ConversationAttachment[],
  ): Promise<boolean> {
    const selection = resolveSendSelection();
    return useChatStore.getState().sendMessage(content, {
      isTemp: draft_mode === "temp",
      modelConfigId: selection.config_id,
      model: selection.model,
      reasoningEffort: selection.reasoning_effort,
      attachments,
    });
  }

  /** 新建会话：回到草稿页并清掉临时模式。 */
  function handleNewSession(): void {
    resetDraftMode();
    navigate("/chat");
  }

  /**
   * 页头标题以会话列表为优先来源。
   *
   * `rename()` 只刷新 `session_store.conversations`，从不写 `chat_store.conversation`
   * （后者只由后端快照赋值）。若标题只读 `conversation.title`，改名后页头会一直显示旧值，
   * 直到下一次快照刷新——手机端顶栏是唯一改名入口，这个滞后最刺眼。
   *
   * 反向依赖不成立：`chat_store` 已经 import `session_store`（`chat_store.ts`），
   * 所以不能让 `session_store` 反过来依赖 `chat_store`。让页面来合并，两侧都不用改依赖方向。
   */
  const listed_title = useSessionStore(
    (state) =>
      conversationId
        ? state.conversations.find((item) => item.id === conversationId)?.title
        : undefined,
  );
  const title =
    listed_title ?? conversation?.title ?? (is_loading ? "加载中…" : "新会话");

  function openRename(): void {
    if (!conversation) {
      return;
    }
    // 预填用合并后的标题：否则第二次点开会看到改名前的旧值。
    setTitleDraft(title);
    setRenameOpen(true);
  }

  async function handleRename(): Promise<void> {
    const next_title = title_draft.trim();
    // 比较基线同样用合并后的标题，避免「明明改了却被判成没改」而静默关窗。
    if (!conversation || !next_title || next_title === title) {
      setRenameOpen(false);
      return;
    }
    const succeeded = await useSessionStore.getState().rename(conversation.id, next_title);
    if (succeeded) {
      setRenameOpen(false);
    }
  }

  const is_load_failed = !is_loading && !conversation && Boolean(last_error);

  const top_bar = is_narrow ? (
    <MobileTopBar
      left={
        <CircleButton label="会话历史" onClick={openSessionDrawer}>
          <PanelLeft size={19} />
        </CircleButton>
      }
      title={
        conversation ? (
          <button
            type="button"
            onClick={openRename}
            title="点击重命名"
            className="mx-auto block max-w-full truncate rounded-pill px-2 py-1 text-[16px] font-semibold tracking-[-0.01em] text-fg"
          >
            {title}
          </button>
        ) : (
          <h1 className="truncate text-[16px] font-semibold tracking-[-0.01em] text-fg">
            {title}
          </h1>
        )
      }
      right={
        <CircleButton label="新建会话" onClick={handleNewSession}>
          <SquarePen size={18} />
        </CircleButton>
      }
    />
  ) : (
    <DesktopChatHeader
      title={title}
      conversation={conversation}
      is_loading={is_loading}
      has_streaming_node={has_streaming_node}
      on_open_branch_tree={() => setBranchTreeOpen(true)}
      is_branch_tree_available={Boolean(conversation) && !is_loading}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {top_bar}

      {conversation?.isTemp && has_messages ? (
        <div className="flex shrink-0 items-center gap-2 px-4 py-1.5 text-[12px] text-fg-soft md:px-6">
          <span className="min-w-0 flex-1 truncate">
            临时会话不会保存，关闭应用后消失
          </span>
        </div>
      ) : null}

      {is_not_configured && has_messages ? (
        <div className="flex shrink-0 items-center gap-2 px-4 py-2 text-[13px] text-fg md:px-6">
          <AlertCircle size={15} className="shrink-0 text-danger" />
          <span className="min-w-0 flex-1">{last_error ?? NO_MODEL_MESSAGE}</span>
          <Button size="sm" variant="secondary" onClick={() => navigate("/settings/model")}>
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
                onClick={() => conversationId && void loadConversation(conversationId)}
              >
                重试
              </Button>
            }
          />
        </div>
      ) : !conversationId ? (
        <ChatHero
          on_send={handleStartConversation}
          binding={composer_binding}
          draft_text={draft_text}
          on_draft_change={setDraftText}
          is_temp={draft_mode === "temp"}
        />
      ) : is_loading ? (
        <MessageList model_selection={model_selection} />
      ) : !has_messages ? (
        <ChatHero
          on_send={handleSend}
          binding={composer_binding}
          is_temp={Boolean(conversation?.isTemp)}
        />
      ) : (
        <>
          <MessageList model_selection={model_selection} />
          <div className="shrink-0">
            <div className="mx-auto w-full max-w-[780px] px-3 pb-3 pt-1 md:px-6 md:pb-5">
              {embedding_status?.state === "loading" &&
              embedding_status.phase === "downloading" ? (
                <EmbeddingProgressBanner status={embedding_status} />
              ) : embedding_status?.state === "failed" && is_generating ? (
                <p className="mb-2 flex items-start gap-1.5 rounded-card bg-surface/80 px-3 py-2 text-[12px] leading-relaxed text-fg-soft">
                  <AlertCircle size={13} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 break-words">
                    本地记忆模型不可用，可在记忆页重试加载
                  </span>
                </p>
              ) : null}
              <ChatComposer {...composer_binding} on_send={handleSend} />
            </div>
          </div>
        </>
      )}

      {is_branch_tree_open && conversation ? (
        <BranchTreeDialog on_close={() => setBranchTreeOpen(false)} />
      ) : null}

      <Dialog open={is_rename_open} onOpenChange={setRenameOpen}>
        <DialogContent size="sm">
          <DialogHeader title="重命名会话" description="修改后立即生效。" />
          <DialogBody>
            <TextInput
              value={title_draft}
              placeholder="会话标题"
              onChange={(event) => setTitleDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void handleRename();
                }
              }}
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRenameOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!title_draft.trim()}
              onClick={() => void handleRename()}
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 桌面端页头：标题、临时标记、分支结构与转为正式。 */
function DesktopChatHeader({
  title,
  conversation,
  is_loading,
  has_streaming_node,
  on_open_branch_tree,
  is_branch_tree_available,
}: {
  title: string;
  conversation: ReturnType<typeof useChatStore.getState>["conversation"];
  is_loading: boolean;
  has_streaming_node: boolean;
  on_open_branch_tree: () => void;
  is_branch_tree_available: boolean;
}) {
  const navigate = useNavigate();
  const convertTemp = useSessionStore((state) => state.convertTemp);
  const [is_converting, setConverting] = useState(false);

  async function handleConvertTemp(): Promise<void> {
    if (!conversation || !conversation.isTemp || is_converting || has_streaming_node) {
      return;
    }
    setConverting(true);
    const new_id = await convertTemp(conversation.id);
    setConverting(false);
    if (new_id) {
      navigate(`/chat/${new_id}`);
    }
  }

  return (
    <header className="flex h-14 shrink-0 items-center gap-2 px-6">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h1 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-fg">
          {title}
        </h1>
        {conversation?.isTemp ? (
          <span className="shrink-0 rounded-pill bg-accent-soft px-2 text-[11px] leading-5 text-accent">
            临时
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <IconButton
          label="分支结构"
          title={
            is_branch_tree_available ? "查看分支结构" : "会话加载后可查看分支结构"
          }
          disabled={!is_branch_tree_available}
          onClick={on_open_branch_tree}
        >
          <GitBranch size={17} />
        </IconButton>
        {conversation?.isTemp ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={is_converting || has_streaming_node}
            title={has_streaming_node ? "生成结束后才能转为正式会话" : undefined}
            onClick={() => void handleConvertTemp()}
          >
            <ArrowUpRight size={14} />
            {is_converting ? "转换中…" : "转为正式"}
          </Button>
        ) : null}
        {is_loading ? null : null}
      </div>
    </header>
  );
}

/** 空会话主视觉：居中标题 + 贴底输入条 + 四枚快捷气泡。 */
function ChatHero({
  on_send,
  binding,
  draft_text,
  on_draft_change,
  is_temp = false,
}: {
  on_send: (
    content: string,
    attachments: ConversationAttachment[],
  ) => boolean | Promise<boolean>;
  binding: ComposerBindingProps;
  draft_text?: string;
  on_draft_change?: (text: string) => void;
  is_temp?: boolean;
}) {
  return (
    /*
     * 桌面端整块垂直居中（视觉平衡）。
     * 手机上把输入条贴到导航栏上方：标题区吃满剩余空间（flex-1 居中），
     * 输入条固定在底部——单手拇指不挪手就能够到输入框与发送键。
     */
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3 pt-4 md:justify-center md:px-6 md:pb-16">
      <div className="flex w-full max-w-[780px] flex-col max-md:min-h-0 max-md:flex-1 md:mx-auto">
        {/* 只给主内容打标记：下面的输入条属于「底部输入区」，换页时原地不动。 */}
        <div
          data-page-content=""
          className="flex flex-1 items-center justify-center pb-6 text-center md:mb-10 md:block md:flex-none md:pb-0"
        >
          <div>
            <h2 className="text-[24px] font-medium leading-[1.25] tracking-[-0.03em] text-fg md:text-[32px]">
              开始一段对话
            </h2>
            {is_temp ? (
              <p className="mt-2 flex justify-center">
                <span className="inline-flex items-center rounded-pill bg-surface/80 px-3 py-1 text-[12.5px] font-medium text-fg-soft">
                  临时会话：关闭应用后不会保存
                </span>
              </p>
            ) : null}
          </div>
        </div>
        <div className="shrink-0">
          <ChatComposer
            {...binding}
            on_send={on_send}
            show_suggestions
            draft_text={draft_text}
            on_draft_change={on_draft_change}
          />
        </div>
      </div>
    </div>
  );
}

/** 聊天生成期间展示本地记忆模型的下载进度，不打断对话流。 */
function EmbeddingProgressBanner({ status }: { status: MemoryEmbeddingStatus }) {
  const percent = progressPercent(status);
  const description = describeEmbeddingProgress(status);

  return (
    <div className="mb-2 min-w-0 rounded-card bg-surface/80 px-3 py-2">
      <p className="min-w-0 break-words text-[12px] text-fg">
        {status.phase === "loading"
          ? "正在加载本地记忆模型…"
          : `正在准备本地记忆模型 · ${percent}%`}
      </p>
      {status.phase === "loading" ? null : (
        <>
          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-pill bg-hover">
            <div
              // 当前文件名变化时重新挂载，避免跨文件重置产生过渡滞后。
              key={status.currentFile ?? "idle"}
              className={cn(
                "h-full rounded-pill bg-accent",
                percent > 0 ? "transition-[width] duration-200" : "transition-none",
              )}
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="mt-1 min-w-0 truncate text-[11px] text-muted">
            {description ?? "正在准备模型文件"}
          </p>
        </>
      )}
    </div>
  );
}
