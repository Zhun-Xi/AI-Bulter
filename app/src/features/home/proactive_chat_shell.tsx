import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useOutlet } from "react-router-dom";
import { PanelLeft, SquarePen } from "lucide-react";
import { listConversations } from "@/api/conversation_api";
import type {
  ConversationAttachment,
  ConversationSummary,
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
import {
  findContinuableTopicConversation,
  isWithinTopicContinuityWindow,
} from "@/shared/lib/topic_continuity";
import { useAppStore } from "@/stores/app_store";
import {
  stopGenerationForConversation,
  useChatStore,
  type SendMessageOptions,
} from "@/stores/chat_store";
import { useComposeDraftStore } from "@/stores/compose_draft_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { useSessionStore } from "@/stores/session_store";
import { useHistoryStore } from "@/features/history/history_store";
import { ChatComposer } from "@/features/chat/chat_composer";
import { cancel_message_flight } from "@/features/chat/message_flight";
import type { ChatModelSelection } from "@/features/chat/model_selector";
import { usePageChrome, type PageHeaderAction } from "@/app/shell/page_chrome";
import { CircleButton } from "@/ui/primitives/button";
import { DURATION_QUICK, EASE_OUT } from "@/ui/motion/curves";
import { plan_layer_transition } from "@/ui/motion/layer_transition";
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
  conversation_id: string | null;
}

const HOME_PATH = "/chat";
const HISTORY_PATH = "/chat/history";

function is_layer_pair(from_path: string, to_path: string): boolean {
  return (
    (from_path === HOME_PATH && to_path === HISTORY_PATH) ||
    (from_path === HISTORY_PATH && to_path === HOME_PATH)
  );
}

function read_translate_y_px(element: HTMLElement): number {
  const transform = window.getComputedStyle(element).transform;
  if (!transform || transform === "none") {
    return 0;
  }
  try {
    return new DOMMatrixReadOnly(transform).m42;
  } catch {
    const match = /matrix(?:3d)?\(([^)]+)\)/.exec(transform);
    if (!match) {
      return 0;
    }
    const parts = match[1].split(",");
    const value = Number.parseFloat(parts[parts.length > 6 ? 13 : 5] ?? "0");
    return Number.isFinite(value) ? value : 0;
  }
}

function read_inner_translate_y_px(pane: HTMLElement): number {
  const scroller = pane.querySelector<HTMLElement>("[data-page-content]");
  const content = scroller?.firstElementChild;
  return content instanceof HTMLElement ? read_translate_y_px(content) : 0;
}

function reset_inner_translate(pane: HTMLElement): void {
  const scroller = pane.querySelector<HTMLElement>("[data-page-content]");
  const content = scroller?.firstElementChild;
  if (content instanceof HTMLElement) {
    content.style.transform = "";
    content.style.willChange = "";
  }
}

function read_pane_visual(element: HTMLElement): { y_px: number; opacity: number } {
  const raw_opacity = Number.parseFloat(window.getComputedStyle(element).opacity);
  return {
    // 总视觉位移 = 外层容器位移 + 内层 ElasticScrollView 冻结的拉动位移。
    y_px: read_translate_y_px(element) + read_inner_translate_y_px(element),
    opacity: Number.isFinite(raw_opacity) ? raw_opacity : 1,
  };
}

/** 顶栏「新建会话」入口：淡入出现，不突然 display 出来。 */
function NewSessionHeaderAction({ on_click }: { on_click: () => void }) {
  const wrap_ref = useRef<HTMLSpanElement | null>(null);

  useLayoutEffect(() => {
    const element = wrap_ref.current;
    if (!element || prefersReducedMotion() || typeof element.animate !== "function") {
      return;
    }
    const animation = element.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: DURATION_QUICK,
      easing: EASE_OUT,
    });
    animation.finished.then(
      () => animation.cancel(),
      () => {
        // 卸载取消时无需处理。
      },
    );
  }, []);

  return (
    <span
      ref={wrap_ref}
      className="inline-flex size-11 shrink-0 items-center justify-center"
    >
      <CircleButton label="新建会话" onClick={on_click}>
        <SquarePen size={18} />
      </CircleButton>
    </span>
  );
}

/**
 * 顶栏标题层切换：历史 ↔ 首页提示标题在同一格子里交叉淡化，不硬切。
 * 历史内部因滚动导致的会话名变化直接更新文本，不反复播切换动画。
 */
function ShellLayerTitle({
  is_history,
  history_title,
  home_armed,
}: {
  is_history: boolean;
  history_title: string;
  home_armed: boolean;
}) {
  const current_kind: "home" | "history" = is_history ? "history" : "home";
  const [pair, setPair] = useState<{
    current: "home" | "history";
    previous: "home" | "history" | null;
  }>({ current: current_kind, previous: null });

  if (pair.current !== current_kind) {
    setPair({ current: current_kind, previous: pair.current });
  }

  const prev_ref = useRef<HTMLSpanElement | null>(null);
  const curr_ref = useRef<HTMLSpanElement | null>(null);
  const anims_ref = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    if (pair.previous === null) {
      return;
    }
    if (prefersReducedMotion()) {
      setPair({ current: current_kind, previous: null });
      return;
    }
    const prev_el = prev_ref.current;
    const curr_el = curr_ref.current;
    // 两个 span 都按 current_kind 重新挂载，自然透明度均为 1：
    // 旧标题固定从 1 淡出，新标题必须从 0 淡入（不能读自然值 1，否则会直接盖住旧标题）。
    const prev_opacity = 1;
    const curr_opacity = 0;

    const previous_anims = anims_ref.current;
    anims_ref.current = [];
    for (const animation of previous_anims) {
      animation.cancel();
    }

    const anims: Animation[] = [];
    const curr_anims: Animation[] = [];
    if (prev_el && typeof prev_el.animate === "function") {
      anims.push(
        prev_el.animate([{ opacity: prev_opacity }, { opacity: 0 }], {
          duration: 140,
          easing: EASE_OUT,
          fill: "both",
        }),
      );
    }
    if (curr_el && typeof curr_el.animate === "function") {
      const curr_anim = curr_el.animate([{ opacity: curr_opacity }, { opacity: 1 }], {
        duration: DURATION_QUICK,
        delay: 20,
        easing: EASE_OUT,
        fill: "both",
      });
      anims.push(curr_anim);
      curr_anims.push(curr_anim);
    }
    anims_ref.current = anims;

    // 只 cancel 终态为 opacity:1 的当前标题动画；旧标题的淡出 fill 必须保持到 React 卸载它，
    // 否则 cancel 会让旧标题回退到 opacity:1 闪一帧。
    const timer = window.setTimeout(() => {
      for (const animation of curr_anims) {
        animation.cancel();
      }
      if (anims_ref.current === anims) {
        anims_ref.current = [];
      }
      setPair((prev) =>
        prev.current === current_kind ? { current: prev.current, previous: null } : prev,
      );
    }, 230);

    return () => {
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current_kind]);

  return (
    <span className="inline-grid min-w-0 max-w-full items-center text-[16px] font-semibold leading-[1.35] tracking-[-0.01em] text-fg md:text-[15px]">
      {pair.previous !== null ? (
        <span
          key={`prev-${current_kind}`}
          ref={prev_ref}
          aria-hidden="true"
          className="col-start-1 row-start-1 flex min-w-0 max-w-full items-center"
        >
          {pair.previous === "history" ? (
            <span className="truncate">{history_title}</span>
          ) : (
            <HintTitle armed={false} />
          )}
        </span>
      ) : null}
      <span
        key={`curr-${current_kind}`}
        ref={curr_ref}
        className="col-start-1 row-start-1 flex min-w-0 max-w-full items-center"
      >
        {current_kind === "history" ? (
          <span className="truncate">{history_title}</span>
        ) : (
          <HintTitle armed={home_armed} />
        )}
      </span>
    </span>
  );
}

/**
 * 主动服务壳层（/chat 与 /chat/history 共用）：
 * - 统一注册顶栏与底栏（底部导航栏本身不动）；
 * - 固定底部 ChatComposer overlay，层切换期间不移动、不重挂载；
 * - 主内容层容器在首页/历史之间切换并做滑入过渡；
 * - 首页/未绑定历史发送：20 分钟防抖内复用最近会话并绑定进入历史，
 *   超过窗口或用户显式新建会话才创建新会话。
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
  const outlet = useOutlet();
  const committed_outlet_ref = useRef(outlet);
  const [stage, setStage] = useState<{
    path: string;
    leaving: { key: string; element: ReactNode } | null;
  }>({ path: location.pathname, leaving: null });

  // 路由变化的同一次渲染里捕获旧 outlet，保证 React 提交 DOM 时新旧两层已经在树中，
  // 不会出现「先卸载旧层绘制一帧空屏，再挂载新层」的中间帧。
  if (stage.path !== location.pathname) {
    const outgoing_path = stage.path;
    setStage({
      path: location.pathname,
      leaving: is_layer_pair(outgoing_path, location.pathname)
        ? { key: outgoing_path, element: committed_outlet_ref.current }
        : null,
    });
  }
  const has_leaving = stage.leaving !== null;
  const has_leaving_ref = useRef(has_leaving);
  has_leaving_ref.current = has_leaving;

  useLayoutEffect(() => {
    committed_outlet_ref.current = outlet;
  }, [outlet]);

  const pending_send_ref = useRef(false);
  const main_content_ref = useRef<HTMLDivElement | null>(null);
  const composer_overlay_ref = useRef<HTMLDivElement | null>(null);
  const previous_path_ref = useRef<string | null>(null);
  const entering_pane_ref = useRef<HTMLDivElement | null>(null);
  const leaving_pane_ref = useRef<HTMLDivElement | null>(null);
  const running_anims_ref = useRef<Animation[]>([]);
  const animated_panes_ref = useRef<Set<HTMLElement>>(new Set());
  const transition_total_ms_ref = useRef(0);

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

  // 路由层联动：进入首页解除历史绑定并清空视图；进入未绑定历史清空视图以便发送时按防抖复用或新建。
  // 有退场历史层正在淡出时，延迟到退场结束再清绑定与 chat_store，避免淡出第一帧列表内容跳变。
  useEffect(() => {
    if (location.pathname === HOME_PATH) {
      useProactiveLayerStore.getState().report_history_top(null);
      const clear_bound_state = (): void => {
        if (useHistoryStore.getState().bound_conversation_id !== null) {
          useHistoryStore.getState().set_bound_conversation(null);
        }
        if (useChatStore.getState().conversation_id !== null) {
          useChatStore.getState().clear();
        }
        useSessionStore.getState().select(null);
      };
      const delay_ms = has_leaving_ref.current ? transition_total_ms_ref.current : 0;
      if (delay_ms <= 0) {
        clear_bound_state();
        return;
      }
      const timer = window.setTimeout(clear_bound_state, delay_ms);
      return () => window.clearTimeout(timer);
    } else if (location.pathname === HISTORY_PATH) {
      useProactiveLayerStore.getState().report_history_top(null);
      if (!useHistoryStore.getState().bound_conversation_id) {
        if (useChatStore.getState().conversation_id !== null) {
          useChatStore.getState().clear();
        }
      }
    }
  }, [location.pathname]);

  // 首页/未绑定历史发送：新建会话后立即绑定并切到全部历史；复用已有会话在发送前已绑定。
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

  // 层切换过渡：同轴视差 + 错峰交叉淡化，只动主内容层，标题栏、底栏、输入条原地不动。
  // 旧层保留挂载在底层淡出，新层在首帧绘制前以 opacity 0 挂上并落位，杜绝空屏与突然 display。
  useLayoutEffect(() => {
    const previous_path = previous_path_ref.current;
    previous_path_ref.current = location.pathname;
    if (previous_path === null || previous_path === location.pathname) {
      return;
    }

    const entering_history = location.pathname === HISTORY_PATH;
    const layer_store = useProactiveLayerStore.getState();
    const request = layer_store.transition_request;
    if (request !== null) {
      layer_store.set_transition_request(null);
    }

    const plan = plan_layer_transition({
      direction: entering_history ? "to_history" : "to_home",
      trigger: request?.trigger ?? "button",
      offset_px: request?.offset_px ?? 0,
      velocity_px_ms: request?.velocity_px_ms ?? 0,
      reduced_motion: prefersReducedMotion(),
    });
    transition_total_ms_ref.current = plan.total_duration_ms + 20;

    const entering_el = entering_pane_ref.current;
    const leaving_el = has_leaving ? leaving_pane_ref.current : null;

    // 必须先读 getComputedStyle 的实时值再 cancel 旧动画：cancel 后再读会退回未动画样式而跳变。
    const live_entering = entering_el ? read_pane_visual(entering_el) : null;
    const live_leaving = leaving_el ? read_pane_visual(leaving_el) : null;
    const was_entering_animated =
      entering_el !== null && animated_panes_ref.current.has(entering_el);
    const was_leaving_animated =
      leaving_el !== null && animated_panes_ref.current.has(leaving_el);

    const previous_anims = running_anims_ref.current;
    running_anims_ref.current = [];
    animated_panes_ref.current = new Set();
    for (const animation of previous_anims) {
      animation.cancel();
    }

    if (!entering_el || typeof entering_el.animate !== "function") {
      setStage((prev) => (prev.leaving ? { ...prev, leaving: null } : prev));
      return;
    }

    // 入场层接管为活跃层：内层位移清零，由外层统一承载位移（0 + 总位移 == 原总位移，像素级连续）。
    reset_inner_translate(entering_el);

    const anims: Animation[] = [];
    const entering_anims: Animation[] = [];
    const tracked_panes = new Set<HTMLElement>([entering_el]);

    if (leaving_el && typeof leaving_el.animate === "function") {
      // 刚提交的退场层：内层保留手指拉出的位移 d，外层从 0 开始做增量位移 0 → ±96px；
      // 中途反向的退场层：内层已清零，从实时总位移接续，避免跳变。
      if (was_leaving_animated) {
        reset_inner_translate(leaving_el);
      }
      const exit_from_y =
        was_leaving_animated && live_leaving ? live_leaving.y_px : plan.exit.from_y_px;
      const exit_from_opacity =
        was_leaving_animated && live_leaving
          ? live_leaving.opacity
          : plan.exit.from_opacity;
      if (plan.exit.transform_duration_ms > 0) {
        anims.push(
          leaving_el.animate(
            [
              { transform: `translate3d(0, ${exit_from_y.toFixed(2)}px, 0)` },
              { transform: `translate3d(0, ${plan.exit.to_y_px.toFixed(2)}px, 0)` },
            ],
            {
              duration: plan.exit.transform_duration_ms,
              easing: plan.exit.transform_easing,
              fill: "both",
            },
          ),
        );
      }
      anims.push(
        leaving_el.animate(
          [{ opacity: exit_from_opacity }, { opacity: plan.exit.to_opacity }],
          {
            duration: plan.exit.opacity_duration_ms,
            delay: plan.exit.opacity_delay_ms,
            easing: plan.exit.opacity_easing,
            fill: "both",
          },
        ),
      );
      tracked_panes.add(leaving_el);
    }

    const enter_from_y =
      was_entering_animated && live_entering ? live_entering.y_px : plan.enter.from_y_px;
    const enter_from_opacity =
      was_entering_animated && live_entering
        ? live_entering.opacity
        : plan.enter.from_opacity;
    if (plan.enter.transform_duration_ms > 0) {
      const transform_anim = entering_el.animate(
        [
          { transform: `translate3d(0, ${enter_from_y.toFixed(2)}px, 0)` },
          { transform: "translate3d(0, 0px, 0)" },
        ],
        {
          duration: plan.enter.transform_duration_ms,
          easing: plan.enter.transform_easing,
          fill: "both",
        },
      );
      anims.push(transform_anim);
      entering_anims.push(transform_anim);
    }
    const opacity_anim = entering_el.animate(
      [{ opacity: enter_from_opacity }, { opacity: plan.enter.to_opacity }],
      {
        duration: plan.enter.opacity_duration_ms,
        delay: plan.enter.opacity_delay_ms,
        easing: plan.enter.opacity_easing,
        fill: "both",
      },
    );
    anims.push(opacity_anim);
    entering_anims.push(opacity_anim);

    running_anims_ref.current = anims;
    animated_panes_ref.current = tracked_panes;

    // 多留 20ms 缓冲，确保入场动画已走到终态再 cancel（终态 opacity:1 / transform:none
    // 与自然样式一致，不会闪）；退场层的 fill 动画绝不能在这里 cancel——cancel 会让它
    // 回退到自然样式（opacity:1、无位移），在 React 卸载它之前闪出一帧旧页面。
    const cleanup_ms = plan.total_duration_ms + 20;
    const timer = window.setTimeout(() => {
      for (const animation of entering_anims) {
        animation.cancel();
      }
      if (running_anims_ref.current === anims) {
        running_anims_ref.current = [];
        animated_panes_ref.current = new Set();
      }
      setStage((prev) => (prev.leaving ? { ...prev, leaving: null } : prev));
    }, cleanup_ms);

    return () => {
      // 只清定时器、不在这里 cancel 动画：下一次切层若紧接着发生（中途反向），
      // 下一个 effect 需要先读到实时位移/透明度才能从当前点平滑折返。
      window.clearTimeout(timer);
    };
    // 故意只依赖 location.pathname：退场结束时 setStage 清空 leaving 不应重播动画。
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

  /** 载入会话快照；成功标准是快照已落到当前视图，而不只是 id 已切换。 */
  async function loadConversationSnapshot(conversation_id: string): Promise<boolean> {
    const chat = useChatStore.getState();
    if (
      chat.conversation_id === conversation_id &&
      chat.conversation?.id === conversation_id
    ) {
      return true;
    }
    if (chat.conversation_id !== null) {
      useChatStore.getState().clear();
    }
    await useChatStore.getState().loadConversation(conversation_id);
    return useChatStore.getState().conversation?.id === conversation_id;
  }

  /** 取全量会话列表（不受侧栏搜索过滤影响），挑出 20 分钟内可沿用的最近普通会话。 */
  async function resolveContinuableConversation(
    now: number,
  ): Promise<ConversationSummary | null> {
    let summaries = useSessionStore.getState().conversations;
    try {
      summaries = await listConversations();
    } catch {
      // 列表读取失败时退回缓存，最坏情况退回新建会话。
    }
    return findContinuableTopicConversation(summaries, now);
  }

  /**
   * 在既有会话继续发送：先载入快照、绑定并进入历史，再追加本轮消息。
   * 返回 null 表示前置载入失败（调用方退回新建），false 表示当前会话仍在生成等发送失败。
   */
  async function sendInContinuableConversation(
    conversation_id: string,
    content: string,
    send_options: SendMessageOptions,
  ): Promise<boolean | null> {
    const loaded = await loadConversationSnapshot(conversation_id);
    if (!loaded) {
      return null;
    }
    useHistoryStore.getState().set_bound_conversation(conversation_id);
    useHistoryStore.getState().request_scroll_to_bottom();
    if (location.pathname !== "/chat/history") {
      enter_history_layer(navigate);
    }
    if (
      useChatStore.getState().is_generating ||
      useChatStore.getState().active_generation_ids.includes(conversation_id)
    ) {
      // 目标会话仍在生成：不阻断发送，直接转入「待发送」队列并请求当前 step 让位；
      // 先取消普通发送飞行，避免「sent」幽灵等待尚未落库的节点。
      cancel_message_flight();
      const queued_id = useChatStore.getState().enqueueMessage(content, {
        ...send_options,
        conversationId: conversation_id,
      });
      return Boolean(queued_id);
    }
    return useChatStore.getState().sendMessage(content, send_options);
  }

  /** 新建非临时会话：清掉旧视图/绑定，发送首条消息并交给待绑定 effect 接管。 */
  async function sendInNewConversation(
    content: string,
    send_options: SendMessageOptions,
  ): Promise<boolean> {
    if (useChatStore.getState().conversation_id !== null) {
      useChatStore.getState().clear();
    }
    if (
      location.pathname === "/chat/history" &&
      useHistoryStore.getState().bound_conversation_id !== null
    ) {
      useHistoryStore.getState().set_bound_conversation(null);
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
      if (succeeded) {
        useComposeDraftStore.getState().clearNewSessionRequest();
      }
      return succeeded;
    } catch (error) {
      if (!useChatStore.getState().conversation_id) {
        pending_send_ref.current = false;
      }
      throw error;
    }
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
    const send_options: SendMessageOptions = {
      isTemp: false,
      modelConfigId: selection.config_id,
      model: selection.model,
      reasoningEffort: selection.reasoning_effort,
      attachments,
    };
    const now = Date.now();
    const bound = location.pathname === "/chat/history"
      ? useHistoryStore.getState().bound_conversation_id
      : null;
    const force_new = useComposeDraftStore.getState().new_session_requested;

    // 1. 历史层已绑定会话：20 分钟窗口内继续该会话；超过窗口才切新话题。
    if (bound && !force_new) {
      const loaded = await loadConversationSnapshot(bound);
      if (!loaded) {
        pushToast("无法加载当前会话，请稍后重试", "error");
        return false;
      }
      const last_activity =
        useChatStore.getState().conversation?.lastMessageAt ??
        useSessionStore
          .getState()
          .conversations.find((item) => item.id === bound)?.lastMessageAt;
      if (
        last_activity === undefined ||
        isWithinTopicContinuityWindow(last_activity, now)
      ) {
        useHistoryStore.getState().request_scroll_to_bottom();
        return useChatStore.getState().sendMessage(content, send_options);
      }
      // 已超过 20 分钟：落到下面的新建分支。
    } else if (!bound && !force_new) {
      // 2. 首页 / 未绑定历史：20 分钟内沿用最近会话；没有可沿用的才新建普通会话。
      const continuable = await resolveContinuableConversation(now);
      if (continuable) {
        const continued = await sendInContinuableConversation(
          continuable.id,
          content,
          send_options,
        );
        if (continued !== null) {
          return continued;
        }
      }
    }

    // 3. 超过防抖窗口、显式新建会话或没有可复用会话：新建非临时会话。
    return sendInNewConversation(content, send_options);
  }

  function handleQueueSend(
    content: string,
    attachments: ConversationAttachment[],
  ): string | null {
    const target_id = useHistoryStore.getState().bound_conversation_id;
    if (!target_id) {
      return null;
    }
    const selection = resolveSendSelection();
    const has_api_key = selection.config_id
      ? Boolean(configs.find((config) => config.id === selection.config_id)?.hasApiKey)
      : is_model_available;
    if (!has_api_key) {
      pushToast(NO_MODEL_MESSAGE, "error");
      return null;
    }
    const item_id = useChatStore.getState().enqueueMessage(content, {
      isTemp: false,
      modelConfigId: selection.config_id,
      model: selection.model,
      reasoningEffort: selection.reasoning_effort,
      attachments,
      conversationId: target_id,
    });
    if (item_id) {
      useHistoryStore.getState().request_scroll_to_bottom();
    }
    return item_id;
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
    // 首页新会话为 null（首条消息创建会话后由目标节点认领）；历史页绑定当前会话。
    conversation_id: is_history ? bound_conversation_id : null,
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

  function handleHistoryNewSession(): void {
    useComposeDraftStore.getState().requestNewSession();
    exit_history_layer(navigate);
  }

  const right_actions: PageHeaderAction[] = [
    is_history
      ? {
          id: "new-session",
          label: "新建会话",
          render: (
            <NewSessionHeaderAction on_click={handleHistoryNewSession} />
          ),
        }
      : {
          // 常驻等宽占位（与 CircleButton 同为 size-11），避免右侧按钮出现时把标题挤偏。
          id: "new-session-placeholder",
          label: "",
          render: <span aria-hidden="true" className="block size-11 shrink-0" />,
        },
  ];

  usePageChrome({
    header: {
      titleAlign: is_narrow ? "center" : "left",
      leftActions: left_actions,
      rightActions: right_actions,
      title: (
        <ShellLayerTitle
          is_history={is_history}
          history_title={history_title}
          home_armed={home_armed}
        />
      ),
    },
    tabBar: { visible: true, scrim: false },
  });

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden">
      <div
        ref={main_content_ref}
        className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {stage.leaving ? (
          <div
            key={stage.leaving.key}
            ref={leaving_pane_ref}
            className="pointer-events-none absolute inset-0 z-0 flex flex-col"
            aria-hidden="true"
            inert
          >
            {stage.leaving.element}
          </div>
        ) : null}
        <div
          key={stage.path}
          ref={entering_pane_ref}
          className="relative z-10 flex min-h-0 flex-1 flex-col"
        >
          {outlet}
        </div>
      </div>

      <div
        ref={composer_overlay_ref}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10"
      >
        <div className="relative z-10 mx-auto w-full max-w-[780px] px-3 pb-[calc(12px+var(--mobile-tab-bar-offset))] md:px-6 md:pb-3">
          <div className="pointer-events-auto">
            <ChatComposer
              {...composer_binding}
              on_send={handleSend}
              queue_enabled={Boolean(is_history && bound_conversation_id)}
              on_queue_send={handleQueueSend}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
