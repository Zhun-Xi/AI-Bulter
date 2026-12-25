import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { PanelLeft, SquarePen } from "lucide-react";
import type {
  ConversationAttachment,
  ModelConfigView,
} from "@/types/domain";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import {
  readModelEffort,
  writeModelEffort,
} from "@/shared/lib/model_effort_preference";
import {
  resolveNewSessionModelSelection,
  writeLastUsedModel,
} from "@/shared/lib/new_session_model_preference";
import { useAppStore } from "@/stores/app_store";
import {
  stopGenerationForConversation,
  useChatStore,
} from "@/stores/chat_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { useSessionStore } from "@/stores/session_store";
import { useHistoryStore } from "@/features/history/history_store";
import { ChatComposer } from "@/features/chat/chat_composer";
import type { ChatModelSelection } from "@/features/chat/model_selector";
import { usePageChrome, type PageHeaderAction } from "@/app/shell/page_chrome";
import { GLIDE_EASING, GLIDE_OPEN_MS } from "@/ui/motion/spring";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import { HintTitle } from "./hint_title";
import { enter_history_layer, exit_history_layer } from "./proactive_layer_nav";
import { useProactiveLayerStore } from "./proactive_layer_store";

const NO_MODEL_MESSAGE = "尚未配置可用的模型，请先在设置中完成模型配置。";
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

/**
 * 主动服务壳层（/chat 与 /chat/history 共用）：
 * - 统一注册顶栏与底栏（底部导航栏本身不动）；
 * - 固定底部 ChatComposer overlay，层切换期间不移动、不重挂载；
 * - 主内容层容器在首页/历史之间切换并做滑入过渡；
 * - 首页发送/未绑定历史发送创建非临时会话后立即绑定并进入历史。
 */
export function ProactiveChatShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const is_narrow = useIsNarrow();
  const is_history = location.pathname === "/chat/history";

  const openSessionDrawer = useAppStore((state) => state.openSessionDrawer);
  const pushToast = useAppStore((state) => state.pushToast);

  const configs = useModelConfigStore((state) => state.configs);
  const effective_config_id = useModelConfigStore((state) => state.effective_config_id);
  const is_configs_loading = useModelConfigStore((state) => state.is_loading);
  const refreshModelConfigs = useModelConfigStore((state) => state.refresh);

  const chat_conversation_id = useChatStore((state) => state.conversation_id);
  const chat_is_generating = useChatStore((state) => state.is_generating);
  const active_generation_ids = useChatStore((state) => state.active_generation_ids);
  const refreshProcessSettings = useChatStore((state) => state.refreshProcessSettings);

  const bound_conversation_id = useHistoryStore((state) => state.bound_conversation_id);
  const home_armed = useProactiveLayerStore((state) => state.home_armed);
  const history_visible_conversation_id = useProactiveLayerStore(
    (state) => state.history_visible_conversation_id,
  );
  const history_fallback_title = useProactiveLayerStore(
    (state) => state.history_visible_fallback_title,
  );
  const session_conversations = useSessionStore((state) => state.conversations);

  const [model_selection, setModelSelection] = useState<ChatModelSelection>(
    EMPTY_MODEL_SELECTION,
  );
  const pending_send_ref = useRef(false);
  const main_content_ref = useRef<HTMLDivElement | null>(null);
  const composer_overlay_ref = useRef<HTMLDivElement | null>(null);
  const previous_path_ref = useRef<string | null>(null);

  function commitSelection(next: ChatModelSelection): void {
    writeModelEffort(next.config_id, next.model, next.reasoning_effort);
    if (next.config_id && next.model) {
      writeLastUsedModel({
        config_id: next.config_id,
        model: next.model,
        reasoning_effort: next.reasoning_effort,
      });
    }
    setModelSelection(next);
  }

  function syncSelection(next: ChatModelSelection): void {
    setModelSelection(next);
  }

  // 配置与过程展示配置：启动时 AppShell 已统一拉取，这里只在为空时补一次。
  useEffect(() => {
    void refreshProcessSettings();
  }, [refreshProcessSettings]);

  useEffect(() => {
    if (configs.length > 0 || is_configs_loading) {
      return;
    }
    void refreshModelConfigs();
  }, [configs.length, is_configs_loading, refreshModelConfigs]);

  // 自动校准模型选择：配置回落、模型名归一。
  useEffect(() => {
    if (!effective_config_id) {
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
      const resolved = resolveNewSessionModelSelection(configs, effective_config_id);
      if (resolved) {
        syncSelection(resolved);
      }
      return;
    }
    if (!model_selection.model || !active_config.models.includes(model_selection.model)) {
      const next_model = active_config.model;
      syncSelection({
        ...model_selection,
        reasoning_effort:
          model_selection.reasoning_effort ?? readModelEffort(active_config.id, next_model),
        model: next_model,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    configs,
    effective_config_id,
    is_configs_loading,
    model_selection.config_id,
    model_selection.model,
    model_selection.reasoning_effort,
  ]);

  // 历史内重新生成沿用壳层当前模型/强度选择。
  useEffect(() => {
    useProactiveLayerStore.getState().set_model_selection(model_selection);
  }, [model_selection]);

  // 路由层联动：进入首页解除历史绑定并清空视图；进入未绑定历史清空视图以便首次发送新建会话。
  useEffect(() => {
    if (location.pathname === "/chat") {
      useHistoryStore.getState().set_bound_conversation(null);
      useProactiveLayerStore.getState().report_history_top(null);
      if (useChatStore.getState().conversation_id !== null) {
        useChatStore.getState().clear();
      }
      useSessionStore.getState().select(null);
    } else if (location.pathname === "/chat/history") {
      useProactiveLayerStore.getState().report_history_top(null);
      if (!useHistoryStore.getState().bound_conversation_id) {
        if (useChatStore.getState().conversation_id !== null) {
          useChatStore.getState().clear();
        }
      }
    }
  }, [location.pathname]);

  // 首页/未绑定历史首次发送创建会话后：立即绑定并切到全部历史；已处于历史则仅绑定。
  useEffect(() => {
    if (!pending_send_ref.current) {
      return;
    }
    if (!chat_conversation_id) {
      return;
    }
    const new_id = chat_conversation_id;
    pending_send_ref.current = false;
    useHistoryStore.getState().set_bound_conversation(new_id);
    useHistoryStore.getState().request_scroll_to_bottom();
    if (location.pathname !== "/chat/history") {
      enter_history_layer(navigate);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat_conversation_id]);

  // 层切换过渡：只动主内容容器，标题栏、底栏、输入条原地不动。
  useLayoutEffect(() => {
    const previous_path = previous_path_ref.current;
    previous_path_ref.current = location.pathname;
    if (previous_path === null || previous_path === location.pathname) {
      return;
    }
    const entering_history = previous_path === "/chat" && location.pathname === "/chat/history";
    const exiting_history = previous_path === "/chat/history" && location.pathname === "/chat";
    if (!entering_history && !exiting_history) {
      return;
    }
    if (prefersReducedMotion()) {
      return;
    }
    const content = main_content_ref.current;
    if (!content || typeof content.animate !== "function") {
      return;
    }
    const from = entering_history
      ? "translate3d(0, -100%, 0)"
      : "translate3d(0, 100%, 0)";
    const animation = content.animate(
      [
        { transform: from },
        { transform: "translate3d(0, 0, 0)" },
      ],
      { duration: GLIDE_OPEN_MS, easing: GLIDE_EASING },
    );
    animation.finished.then(
      () => animation.cancel(),
      () => {
        // 被卸载或新动画取消时无需处理。
      },
    );
  }, [location.pathname]);

  // 同步悬浮输入区高度到 CSS 变量（clearance）——层切换期间输入条始终同一 DOM。
  useEffect(() => {
    const body = main_content_ref.current;
    const overlay = composer_overlay_ref.current;
    if (!body || !overlay) {
      return;
    }
    const sync = (): void => {
      body.style.setProperty(
        "--chat-composer-clearance",
        `${Math.ceil(overlay.offsetHeight)}px`,
      );
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(sync);
    observer.observe(overlay);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      useHistoryStore.getState().set_bound_conversation(null);
      useProactiveLayerStore.getState().reset();
    };
  }, []);

  const selected_config =
    configs.find((config) => config.id === model_selection.config_id) ?? null;
  const is_model_available = selected_config
    ? selected_config.hasApiKey
    : configs.some((config) => config.hasApiKey);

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
    const has_api_key = selection.config_id
      ? Boolean(configs.find((config) => config.id === selection.config_id)?.hasApiKey)
      : is_model_available;
    if (!has_api_key) {
      pushToast(NO_MODEL_MESSAGE, "error");
      return false;
    }
    const bound = useHistoryStore.getState().bound_conversation_id;
    const send_options = {
      isTemp: false,
      modelConfigId: selection.config_id,
      model: selection.model,
      reasoningEffort: selection.reasoning_effort,
      attachments,
    };

    if (location.pathname === "/chat/history" && bound) {
      if (useChatStore.getState().conversation_id !== bound) {
        await useChatStore.getState().loadConversation(bound);
        if (useChatStore.getState().conversation_id !== bound) {
          pushToast("无法加载当前会话，请稍后重试", "error");
          return false;
        }
      }
      useHistoryStore.getState().request_scroll_to_bottom();
      return useChatStore.getState().sendMessage(content, send_options);
    }

    // 首页发送 / 未绑定历史首次发送：始终新建非临时会话。
    if (useChatStore.getState().conversation_id !== null) {
      useChatStore.getState().clear();
    }
    pending_send_ref.current = true;
    useHistoryStore.getState().request_scroll_to_bottom();
    try {
      const succeeded = await useChatStore.getState().sendMessage(content, send_options);
      // 极快响应时 started 的 state 更新可能晚于 sendMessage resolve：
      // 只要已经拿到会话 id，就保留待绑定标记交给上面的 effect 完成绑定/切层；
      // 只有确实没有创建会话时才清理，避免留在原页面。
      if (!useChatStore.getState().conversation_id) {
        pending_send_ref.current = false;
      }
      return succeeded;
    } catch (error) {
      if (!useChatStore.getState().conversation_id) {
        pending_send_ref.current = false;
      }
      throw error;
    }
  }

  async function handleStop(): Promise<void> {
    const bound = useHistoryStore.getState().bound_conversation_id;
    const current = useChatStore.getState().conversation_id;
    if (bound && current !== bound) {
      await stopGenerationForConversation(bound);
      await useChatStore.getState().syncActiveGenerations();
      return;
    }
    await useChatStore.getState().stopGeneration();
  }

  const is_bound_current = Boolean(
    bound_conversation_id && chat_conversation_id === bound_conversation_id,
  );
  const is_composer_generating = Boolean(
    is_history &&
      bound_conversation_id &&
      ((is_bound_current && chat_is_generating) ||
        active_generation_ids.includes(bound_conversation_id)),
  );

  const composer_binding: ComposerBindingProps = {
    is_generating: is_composer_generating,
    on_stop: () => void handleStop(),
    configs,
    selection: model_selection,
    on_selection_change: commitSelection,
    on_manage_configs: () => navigate("/settings/model"),
  };

  const history_title = history_visible_conversation_id
    ? (session_conversations.find(
        (item) => item.id === history_visible_conversation_id,
      )?.title ??
      history_fallback_title ??
      "全部历史")
    : "全部历史";

  const left_actions: PageHeaderAction[] = is_narrow
    ? [
        {
          id: "session-drawer",
          label: "会话历史",
          icon: <PanelLeft size={19} />,
          variant: "circle",
          onClick: openSessionDrawer,
        },
      ]
    : [];

  const right_actions: PageHeaderAction[] = is_history
    ? [
        {
          id: "new-session",
          label: "新建会话",
          icon: <SquarePen size={18} />,
          variant: "circle",
          onClick: () => exit_history_layer(navigate),
        },
      ]
    : [];

  usePageChrome({
    header: {
      titleAlign: is_narrow ? "center" : "left",
      leftActions: left_actions,
      rightActions: right_actions,
      title: is_history ? history_title : <HintTitle armed={home_armed} />,
    },
    tabBar: { visible: true, scrim: false },
  });

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      <div
        ref={main_content_ref}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <Outlet />
      </div>

      <div
        ref={composer_overlay_ref}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10"
      >
        {/* 底部对比度增强渐变：存在消息内容 / 小组件时铺在主内容区与悬浮输入栏之间。 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[calc(100%+28px)]"
          style={{
            background:
              "linear-gradient(to top, rgba(0, 0, 0, 0.08) 0%, rgba(0, 0, 0, 0) 100%)",
          }}
        />
        <div className="relative z-10 mx-auto w-full max-w-[780px] px-3 pb-[calc(12px+var(--mobile-tab-bar-offset))] md:px-6 md:pb-6">
          <div className="pointer-events-auto">
            <ChatComposer {...composer_binding} on_send={handleSend} />
          </div>
        </div>
      </div>
    </div>
  );
}
