import { useEffect, useMemo, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { AlertCircle, Loader2 } from "lucide-react";
import { useScheduleStore } from "@/stores/schedule_store";
import { Button } from "@/ui/primitives/button";
import { EmptyState } from "@/ui/primitives/feedback";
import {
  ElasticScrollView,
  type LayerCommitDetail,
} from "@/ui/primitives/elastic_scroll";
import { useHistoryStore } from "@/features/history/history_store";
import { enter_history_layer } from "./proactive_layer_nav";
import { useProactiveLayerStore } from "./proactive_layer_store";
import { useProactiveHomeStore } from "./proactive_store";
import { IdleHintPhrase } from "./idle_hint_phrase";
import { WidgetGrid } from "./widget_grid";

const WELCOME_TEXT = "让我们先聊聊，我来接手你的安排。";
const MATCHED_TITLE = "我帮你整理好了这些事情：";

const CENTERED_TEXT_CLASS =
  "max-w-[560px] text-balance text-center text-[24px] font-medium leading-[1.25] tracking-[-0.03em] text-fg md:text-[32px]";

function IdleText() {
  return (
    <p className={CENTERED_TEXT_CLASS}>
      <span className="block">今天暂时闲下来了呢</span>
      <span className="block">或者</span>
      <span className="flex items-center justify-center whitespace-nowrap">
        <IdleHintPhrase />
        <span>，我帮你排上</span>
      </span>
    </p>
  );
}

function home_content_key(data: {
  state: string;
  widgets?: { instanceId: string }[];
}): string {
  if (data.state === "matched") {
    return `matched:${(data.widgets ?? []).map((widget) => widget.instanceId).join(",")}`;
  }
  return data.state;
}

/**
 * 主动服务首页内容：三态（welcome / idle / matched）+ 小组件网格。
 *
 * 刷新触发：进入首页 home_open、前台恢复 foreground、nextEvaluationAt 定时 clock、
 * 日程成功写操作 data_change；防并发与丢弃过期响应由 proactive_store 统一处理。
 */
export function ProactiveHomeView() {
  const navigate = useNavigate();
  const status = useProactiveHomeStore((state) => state.status);
  const data = useProactiveHomeStore((state) => state.data);
  const error = useProactiveHomeStore((state) => state.error);
  const refresh = useProactiveHomeStore((state) => state.refresh);
  const retry = useProactiveHomeStore((state) => state.retry);
  const schedule_revision = useScheduleStore((state) => state.data_revision);
  const set_home_armed = useProactiveLayerStore((state) => state.set_home_armed);
  const previous_schedule_revision_ref = useRef(schedule_revision);

  // 进入首页（挂载）= home_open；仅该触发可能写首开日期。
  useEffect(() => {
    void refresh("home_open");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 前台恢复：页面重新可见时触发 foreground。
  useEffect(() => {
    function handleVisibility(): void {
      if (document.visibilityState === "visible") {
        void refresh("foreground");
      }
    }
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [refresh]);

  // 日程成功写操作后立即 data_change；不可见时由 proactive_store 标记失效。
  useEffect(() => {
    if (schedule_revision === previous_schedule_revision_ref.current) {
      return;
    }
    previous_schedule_revision_ref.current = schedule_revision;
    if (document.visibilityState === "visible") {
      void refresh("data_change");
    }
  }, [schedule_revision, refresh]);

  const next_evaluation_at =
    data && data.state !== "welcome" ? data.nextEvaluationAt : null;
  const generated_at = data?.generatedAt ?? null;

  // 到 nextEvaluationAt 触发 clock；两次求值间隔不超过 60 秒（兜底当前事件结束等
  // 后端未返回精确边界的场景），同时避免边界已过时紧循环。
  // 依赖 generatedAt：每次求值后重新排下一次定时器，即使 nextEvaluationAt 没变。
  useEffect(() => {
    if (next_evaluation_at === null) {
      return;
    }
    const delay = Math.min(60_000, Math.max(5_000, next_evaluation_at - Date.now()));
    const timer = window.setTimeout(() => {
      if (document.visibilityState === "visible") {
        void refresh("clock");
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [next_evaluation_at, generated_at, refresh]);

  const previous_layer = useMemo(
    () => ({
      id: "history",
      hint: "松手查看历史会话",
      on_commit: (detail: LayerCommitDetail) =>
        enter_history_layer(navigate, {
          trigger: detail.trigger,
          offset_px: detail.offset_px,
          velocity_px_ms: detail.velocity_px_ms,
        }),
    }),
    [navigate],
  );

  const content_key = data ? home_content_key(data) : "empty";
  const is_initial_loading = status === "loading" && !data;

  return (
    <ElasticScrollView
      data-page-content=""
      className="min-h-0 flex-1"
      content_class_name="flex flex-col"
      previous_layer={previous_layer}
      on_overscroll={(edge, armed) => {
        set_home_armed(edge === "top" && armed);
        // 首次下拉刚越过顶部边缘就开始预取历史：利用松手前的几百毫秒并行加载，
        // 尽量在用户松手切层前就把数据备好（load_initial 内部有并发去重）。
        if (edge === "top" && !useHistoryStore.getState().is_loaded_once) {
          void useHistoryStore.getState().load_initial();
        }
      }}
    >
      <div className="flex min-h-full flex-1 flex-col pb-[calc(var(--chat-composer-clearance,84px)+16px)] pt-[calc(16px+var(--page-header-offset))]">
        {is_initial_loading ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 text-muted">
            <Loader2 size={20} className="animate-spin" />
            <p className="text-[13px]">正在准备主动服务…</p>
          </div>
        ) : status === "error" ? (
          <div className="flex flex-1 items-center justify-center px-3">
            <EmptyState
              icon={<AlertCircle size={22} />}
              title="加载主动服务失败"
              description={error ?? "请稍后重试。"}
              action={
                <Button variant="secondary" onClick={() => void retry()}>
                  重试
                </Button>
              }
            />
          </div>
        ) : data?.state === "welcome" ? (
          <div
            key={content_key}
            className="fade-rise flex flex-1 items-center justify-center px-3 md:px-6"
          >
            <p className={CENTERED_TEXT_CLASS}>{WELCOME_TEXT}</p>
          </div>
        ) : data?.state === "idle" ? (
          <div
            key={content_key}
            className="fade-rise flex flex-1 items-center justify-center px-3 md:px-6"
          >
            <IdleText />
          </div>
        ) : data?.state === "matched" && data.widgets.length > 0 ? (
          <div key={content_key} className="fade-rise flex flex-col">
            <div className="mx-auto w-full max-w-[780px] px-3 md:px-6">
              <h2 className="mb-3 text-[17px] font-semibold leading-[1.4] tracking-[-0.015em] text-fg md:mb-4">
                {MATCHED_TITLE}
              </h2>
            </div>
            <WidgetGrid widgets={data.widgets} />
          </div>
        ) : data?.state === "matched" ? (
          <div className="flex flex-1 items-center justify-center px-3 md:px-6">
            <IdleText />
          </div>
        ) : null}
      </div>
    </ElasticScrollView>
  );
}
