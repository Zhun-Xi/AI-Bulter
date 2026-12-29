import type { NavigateFunction } from "react-router-dom";
import { flushSync } from "react-dom";
import { useHistoryStore } from "@/features/history/history_store";
import {
  useProactiveLayerStore,
  type ProactiveLayerTransitionRequest,
  type ProactiveLayerTransitionTrigger,
} from "./proactive_layer_store";

export type LayerNavMotionOptions = Partial<ProactiveLayerTransitionRequest>;

function write_transition_request(
  options?: LayerNavMotionOptions,
): ProactiveLayerTransitionTrigger {
  const trigger = options?.trigger ?? "button";
  useProactiveLayerStore.getState().set_transition_request({
    trigger,
    offset_px: Math.max(0, options?.offset_px ?? 0),
    velocity_px_ms: Math.max(0, options?.velocity_px_ms ?? 0),
  });
  return trigger;
}

/** 主动服务首页 -> 全部历史（负一层）。历史初始加载与路由切换并行启动。 */
export function enter_history_layer(
  navigate: NavigateFunction,
  options?: LayerNavMotionOptions & { push_up?: boolean },
): void {
  const trigger = write_transition_request(options);
  useProactiveLayerStore.getState().set_home_armed(false);
  useProactiveLayerStore.getState().set_transition_push_up(options?.push_up === true);
  useProactiveLayerStore.getState().report_history_top(null);
  void useHistoryStore.getState().load_initial();
  // 手势/滚轮在原生事件回调中触发：用 react-dom 的 flushSync 包住导航，让 <HashRouter>
  // 默认的 startTransition 也在松手同一帧立即提交。非手势路径不走 flushSync，
  // 避免从 useEffect（如首发消息自动建会话）调用时触发 React 生命周期警告。
  if (trigger === "gesture" || trigger === "wheel") {
    flushSync(() => {
      void navigate("/chat/history");
    });
  } else {
    void navigate("/chat/history");
  }
}

/** 全部历史 -> 主动服务首页（正一层）；解除历史输入条绑定。 */
export function exit_history_layer(
  navigate: NavigateFunction,
  options?: LayerNavMotionOptions,
): void {
  const trigger = write_transition_request(options);
  useProactiveLayerStore.getState().set_home_armed(false);
  useProactiveLayerStore.getState().set_transition_push_up(false);
  useProactiveLayerStore.getState().report_history_top(null);
  // 注意：这里不立即 set_bound_conversation(null)。
  // 退场历史层会保留挂载并淡出一段时间，若现在清空绑定与 chat_store，淡出第一帧列表内容就会跳变。
  // 绑定解除交给 ProactiveChatShell 在退场过渡结束后再执行。
  if (trigger === "gesture" || trigger === "wheel") {
    flushSync(() => {
      void navigate("/chat");
    });
  } else {
    void navigate("/chat");
  }
}
