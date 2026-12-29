import { create } from "zustand";
import type { ChatModelSelection } from "@/features/chat/model_selector";

const EMPTY_MODEL_SELECTION: ChatModelSelection = {
  config_id: null,
  model: null,
  reasoning_effort: null,
};

export type ProactiveLayerTransitionTrigger = "gesture" | "wheel" | "button";

/** 一次性切层过渡上下文：由切层发起方写入，壳层在路由提交的同一帧读取并消费。 */
export interface ProactiveLayerTransitionRequest {
  trigger: ProactiveLayerTransitionTrigger;
  /** 提交瞬间当前层已位移距离（px）。 */
  offset_px: number;
  /** 朝切层方向的初速度（px/ms）。 */
  velocity_px_ms: number;
}

export interface ProactiveLayerState {
  /** 首页顶部越界已达层切换阈值。 */
  home_armed: boolean;
  /** 历史视口顶部第一条实际消息所属会话。 */
  history_visible_conversation_id: string | null;
  history_visible_fallback_title: string | null;
  /** 壳层输入条当前模型/强度选择，历史内重新生成沿用它。 */
  model_selection: ChatModelSelection;
  /** 下一次层切换的初速度/初始位移上下文（消费后立即清空）。 */
  transition_request: ProactiveLayerTransitionRequest | null;
  /** 下一次进入历史是否为从当前会话视图向上推触发（用于连续同轴切层动画）。 */
  transition_push_up: boolean;
  set_transition_push_up: (push_up: boolean) => void;
  set_transition_request: (request: ProactiveLayerTransitionRequest | null) => void;
  set_home_armed: (armed: boolean) => void;
  report_history_top: (
    conversation_id: string | null,
    fallback_title?: string | null,
  ) => void;
  set_model_selection: (selection: ChatModelSelection) => void;
  reset: () => void;
}

export const useProactiveLayerStore = create<ProactiveLayerState>()((set, get) => ({
  home_armed: false,
  history_visible_conversation_id: null,
  history_visible_fallback_title: null,
  model_selection: EMPTY_MODEL_SELECTION,
  transition_request: null,
  transition_push_up: false,
  set_transition_push_up: (push_up) => {
    if (get().transition_push_up !== push_up) {
      set({ transition_push_up: push_up });
    }
  },
  set_transition_request: (request) => set({ transition_request: request }),
  set_home_armed: (armed) => {
    if (get().home_armed !== armed) {
      set({ home_armed: armed });
    }
  },
  report_history_top: (conversation_id, fallback_title = null) => {
    const state = get();
    const same_conversation =
      state.history_visible_conversation_id === conversation_id;
    const same_title =
      conversation_id === null ||
      state.history_visible_fallback_title === fallback_title;
    if (same_conversation && same_title) {
      return;
    }
    set({
      history_visible_conversation_id: conversation_id,
      history_visible_fallback_title: fallback_title,
    });
  },
  set_model_selection: (selection) => {
    const previous = get().model_selection;
    if (
      previous.config_id === selection.config_id &&
      previous.model === selection.model &&
      previous.reasoning_effort === selection.reasoning_effort
    ) {
      return;
    }
    set({ model_selection: selection });
  },
  reset: () =>
    set({
      home_armed: false,
      history_visible_conversation_id: null,
      history_visible_fallback_title: null,
      model_selection: EMPTY_MODEL_SELECTION,
      transition_request: null,
      transition_push_up: false,
    }),
}));
