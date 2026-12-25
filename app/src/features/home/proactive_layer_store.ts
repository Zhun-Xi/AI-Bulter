import { create } from "zustand";
import type { ChatModelSelection } from "@/features/chat/model_selector";

const EMPTY_MODEL_SELECTION: ChatModelSelection = {
  config_id: null,
  model: null,
  reasoning_effort: null,
};

export interface ProactiveLayerState {
  /** 首页顶部越界已达层切换阈值。 */
  home_armed: boolean;
  /** 历史视口顶部第一条实际消息所属会话。 */
  history_visible_conversation_id: string | null;
  history_visible_fallback_title: string | null;
  /** 壳层输入条当前模型/强度选择，历史内重新生成沿用它。 */
  model_selection: ChatModelSelection;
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
    }),
}));
