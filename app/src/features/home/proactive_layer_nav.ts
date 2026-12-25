import type { NavigateFunction } from "react-router-dom";
import { useHistoryStore } from "@/features/history/history_store";
import { useProactiveLayerStore } from "./proactive_layer_store";

/** 主动服务首页 -> 全部历史（负一层）。历史初始加载与路由切换并行启动。 */
export function enter_history_layer(navigate: NavigateFunction): void {
  useProactiveLayerStore.getState().set_home_armed(false);
  useProactiveLayerStore.getState().report_history_top(null);
  void useHistoryStore.getState().load_initial();
  void navigate("/chat/history");
}

/** 全部历史 -> 主动服务首页（正一层）；解除历史输入条绑定。 */
export function exit_history_layer(navigate: NavigateFunction): void {
  useProactiveLayerStore.getState().set_home_armed(false);
  useProactiveLayerStore.getState().report_history_top(null);
  useHistoryStore.getState().set_bound_conversation(null);
  void navigate("/chat");
}
