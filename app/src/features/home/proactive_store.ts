import { create } from "zustand";
import { resolveProactiveHome } from "@/api/proactive_api";
import { readErrorMessage } from "@/stores/app_store";
import { useScheduleStore } from "@/stores/schedule_store";
import type { ProactiveHomeState, ProactiveTrigger } from "@/types/domain";

export type ProactiveStatus = "loading" | "ready" | "error";

export interface ProactiveHomeStoreState {
  status: ProactiveStatus;
  data: ProactiveHomeState | null;
  error: string | null;
  is_refreshing: boolean;
  /** 日程数据在首页不可见时发生变化，下次进入需要重新求值。 */
  is_stale: boolean;
  last_trigger: ProactiveTrigger;
  refresh: (trigger: ProactiveTrigger) => Promise<void>;
  retry: () => Promise<void>;
}

export const useProactiveHomeStore = create<ProactiveHomeStoreState>()((set, get) => {
  let request_seq = 0;
  let inflight = false;
  let inflight_trigger: ProactiveTrigger | null = null;
  let queued_trigger: ProactiveTrigger | null = null;

  async function execute(trigger: ProactiveTrigger): Promise<void> {
    const token = (request_seq += 1);
    set({
      status: get().data ? "ready" : "loading",
      error: null,
      is_refreshing: Boolean(get().data),
      is_stale: false,
      last_trigger: trigger,
    });
    try {
      const next = await resolveProactiveHome(trigger);
      if (token !== request_seq) {
        // 过期响应直接丢弃。
        return;
      }
      set({
        status: "ready",
        data: next,
        error: null,
        is_refreshing: false,
      });
    } catch (error) {
      if (token !== request_seq) {
        return;
      }
      set({
        status: "error",
        error: readErrorMessage(error, "加载主动服务失败"),
        is_refreshing: false,
      });
    }
  }

  async function drain(trigger: ProactiveTrigger): Promise<void> {
    inflight = true;
    inflight_trigger = trigger;
    await execute(trigger);
    while (queued_trigger) {
      const next = queued_trigger;
      queued_trigger = null;
      inflight_trigger = next;
      await execute(next);
    }
    inflight = false;
    inflight_trigger = null;
  }

  return {
    status: "loading",
    data: null,
    error: null,
    is_refreshing: false,
    is_stale: false,
    last_trigger: "home_open",

    refresh: async (trigger) => {
      if (inflight) {
        // 求值进行中再次触发只保留一次排队；重复的 home_open 不排队，
        // 避免 StrictMode 双挂载导致首开规则被第二次求值覆盖。
        if (trigger === "home_open" && inflight_trigger === "home_open") {
          return;
        }
        queued_trigger = trigger;
        return;
      }
      await drain(trigger);
    },

    retry: async () => {
      await get().refresh(get().last_trigger);
    },
  };
});

// 日程成功写操作后标记主动服务缓存失效；首页可见时由视图立即触发 data_change。
let previous_schedule_revision = useScheduleStore.getState().data_revision;
useScheduleStore.subscribe((state) => {
  if (state.data_revision === previous_schedule_revision) {
    return;
  }
  previous_schedule_revision = state.data_revision;
  useProactiveHomeStore.setState({ is_stale: true });
});
