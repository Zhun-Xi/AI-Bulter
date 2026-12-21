import { useEffect, useRef, useState } from "react";
import { ChevronRight, Layers, X } from "lucide-react";
import type { ProcessToolStatus, SummaryItem, ThinkingNavPoint } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import { DURATION_QUICK, DURATION_SMOOTH, EASE_IN, EASE_OUT } from "@/ui/motion/curves";
import { OverlayPortal, useFocusTrap, useScrollLock } from "@/ui/motion/overlay";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { Collapse } from "@/ui/primitives/collapse";
import { MarkdownContent } from "@/ui/primitives/markdown_content";
import { SummaryBehaviorIcon } from "./summary_icons";

export interface ProcessRoundArchive {
  roundId: string;
  roundIndex: number;
  userPrompt: string;
  isStreaming: boolean;
  items: SummaryItem[];
}

export interface ProcessDrawerProps {
  open: boolean;
  rounds: ProcessRoundArchive[];
  active_round_id: string | null;
  on_select_round: (round_id: string) => void;
  on_close: () => void;
}

const MASK_MOTION: PresenceMotion = {
  enter: { from: { opacity: "0" }, to: { opacity: "1" }, duration: DURATION_QUICK, easing: EASE_OUT },
  exit: { from: { opacity: "1" }, to: { opacity: "0" }, duration: DURATION_QUICK, easing: EASE_IN },
};

const SHEET_MOTION: PresenceMotion = {
  enter: {
    from: { transform: "translate3d(0, 100%, 0)" },
    to: { transform: "translate3d(0, 0, 0)" },
    duration: DURATION_SMOOTH + 40,
    easing: EASE_OUT,
  },
  exit: {
    from: { transform: "translate3d(0, 0, 0)" },
    to: { transform: "translate3d(0, 100%, 0)" },
    duration: DURATION_SMOOTH - 40,
    easing: EASE_IN,
  },
};

const SIDE_DRAWER_MOTION: PresenceMotion = {
  enter: {
    from: { transform: "translate3d(100%, 0, 0)" },
    to: { transform: "translate3d(0, 0, 0)" },
    duration: DURATION_SMOOTH,
    easing: EASE_OUT,
  },
  exit: {
    from: { transform: "translate3d(0, 0, 0)" },
    to: { transform: "translate3d(100%, 0, 0)" },
    duration: DURATION_QUICK,
    easing: EASE_IN,
  },
};

const TOOL_STATUS_LABEL: Record<ProcessToolStatus, string> = {
  running: "执行中",
  awaiting_approval: "等待确认",
  success: "已完成",
  failed: "失败",
  canceled: "已取消",
  killed: "已终止",
};

const TOOL_STATUS_CLASS: Record<ProcessToolStatus, string> = {
  running: "bg-accent-soft text-accent",
  awaiting_approval: "bg-accent-soft text-accent",
  success: "bg-hover text-fg-soft",
  failed: "bg-danger-soft text-danger",
  canceled: "bg-hover text-muted",
  killed: "bg-danger-soft text-danger",
};

/**
 * “查看过程”抽屉：
 * - 不采用原始日志列表，沿用 `SummaryItem.icon + SummaryItem.text + >` 折叠摘要结构；
 * - 点击单行展开详情（thinking 原文、mainContent、toolCalling 参数与结果）；
 * - 支持按轮次切换归档与实时查看进行中的本轮过程。
 */
export function ProcessDrawer({
  open,
  rounds,
  active_round_id,
  on_select_round,
  on_close,
}: ProcessDrawerProps) {
  const is_narrow = useIsNarrow();
  const panel_ref = useRef<HTMLDivElement | null>(null);
  const [expanded_ids, setExpandedIds] = useState<Record<string, boolean>>({});

  useBackDismiss(open, on_close);
  useFocusTrap(panel_ref, open, !is_narrow);
  useScrollLock(open);

  useEffect(() => {
    if (!open) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        on_close();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, on_close]);

  const current_round =
    rounds.find((round) => round.roundId === active_round_id) ??
    rounds[rounds.length - 1] ??
    null;

  function toggleItem(id: string): void {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  return (
    <OverlayPortal>
      <Presence
        open={open}
        motion={MASK_MOTION}
        className="fixed left-0 top-[var(--app-top)] z-50 h-[var(--app-height)] w-full bg-[#101828]/28"
        onClick={on_close}
      />
      <Presence
        open={open}
        motion={is_narrow ? SHEET_MOTION : SIDE_DRAWER_MOTION}
        role="dialog"
        aria-modal
        aria-label="查看过程"
        className={cn(
          "fixed z-50 flex flex-col overflow-hidden bg-surface shadow-float",
          is_narrow
            ? "inset-x-0 bottom-0 max-h-[calc(var(--app-height)-var(--safe-top)-48px)] w-full rounded-t-panel pb-[var(--safe-bottom)]"
            : "bottom-0 right-0 top-[var(--app-top)] h-[var(--app-height)] w-[min(440px,92vw)] rounded-l-panel",
        )}
      >
        <div ref={panel_ref} className="flex min-h-0 flex-1 flex-col">
          {is_narrow ? (
            <div className="flex h-5 shrink-0 items-center justify-center" aria-hidden="true">
              <span className="h-1 w-9 rounded-full bg-line-strong" />
            </div>
          ) : null}

          <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-3">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Layers size={16} className="shrink-0 text-fg-soft" />
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-[15.5px] font-semibold tracking-[-0.01em] text-fg">
                  查看过程
                </h2>
                {current_round ? (
                  <p className="truncate text-[12px] text-muted">
                    第 {current_round.roundIndex} 轮
                    {current_round.userPrompt ? ` · ${current_round.userPrompt}` : ""}
                  </p>
                ) : null}
              </div>
            </div>
            {current_round?.isStreaming ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
                <span className="size-1.5 animate-pulse rounded-full bg-accent" />
                处理中
              </span>
            ) : null}
            <button
              type="button"
              aria-label="关闭查看过程"
              onClick={on_close}
              className="inline-flex size-9 touch:size-11 shrink-0 items-center justify-center rounded-full text-fg-soft transition-colors hover:bg-hover hover:text-fg"
            >
              <X size={17} />
            </button>
          </header>

          {rounds.length > 1 ? (
            <div
              data-swipe-exempt=""
              className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line px-4 py-2"
              role="tablist"
              aria-label="切换对话轮次"
            >
              {rounds.map((round) => {
                const is_selected = round.roundId === current_round?.roundId;
                return (
                  <button
                    key={round.roundId}
                    type="button"
                    role="tab"
                    aria-selected={is_selected}
                    title={round.userPrompt || `第 ${round.roundIndex} 轮`}
                    onClick={() => on_select_round(round.roundId)}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-pill px-2.5 py-1 text-[12px] font-medium transition-colors",
                      is_selected
                        ? "bg-accent-soft text-accent"
                        : "bg-hover text-fg-soft hover:text-fg",
                    )}
                  >
                    <span>第 {round.roundIndex} 轮</span>
                    {round.isStreaming ? (
                      <span className="size-1.5 animate-pulse rounded-full bg-accent" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
            {!current_round || current_round.items.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <p className="text-[13.5px] text-fg-soft">
                  {current_round?.isStreaming ? "正在收集本轮处理过程…" : "本轮暂无可展示的过程记录"}
                </p>
              </div>
            ) : (
              <ol className="flex flex-col gap-1.5">
                {current_round.items.map((item) => (
                  <ProcessSummaryRow
                    key={item.id}
                    item={item}
                    expanded={Boolean(expanded_ids[item.id])}
                    on_toggle={() => toggleItem(item.id)}
                  />
                ))}
              </ol>
            )}
          </div>
        </div>
      </Presence>
    </OverlayPortal>
  );
}

function ProcessSummaryRow({
  item,
  expanded,
  on_toggle,
}: {
  item: SummaryItem;
  expanded: boolean;
  on_toggle: () => void;
}) {
  const tool_status = item.detail?.toolCalling?.status;
  const has_detail = Boolean(
    item.detail?.thinking?.trim() ||
      item.detail?.mainContent?.trim() ||
      item.detail?.toolCalling,
  );

  return (
    <li className="overflow-hidden rounded-control bg-hover/60">
      <button
        type="button"
        aria-expanded={expanded}
        disabled={!has_detail}
        onClick={on_toggle}
        className={cn(
          "flex min-h-10 touch:min-h-11 w-full min-w-0 items-center gap-2 px-3 py-2 text-left transition-colors",
          has_detail && "hover:bg-hover",
        )}
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-fg-soft">
          <SummaryBehaviorIcon behavior={item.behavior} icon={item.icon} size={14} />
        </span>

        <span className="min-w-0 flex-1 truncate text-[13.5px] text-fg">{item.text}</span>

        {tool_status === "running" || tool_status === "awaiting_approval" ? (
          <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" />
        ) : tool_status === "failed" || tool_status === "killed" ? (
          <span className="size-1.5 shrink-0 rounded-full bg-danger" />
        ) : null}

        {has_detail ? (
          <ChevronRight
            size={14}
            className={cn(
              "shrink-0 text-muted transition-transform duration-[var(--duration-quick)]",
              expanded && "rotate-90",
            )}
          />
        ) : null}
      </button>

      {has_detail ? (
        <Collapse open={expanded}>
          <div className="border-t border-line bg-surface/65 px-3 py-2.5 text-[12.5px] leading-relaxed text-fg-soft">
            <ProcessItemDetailView item={item} />
          </div>
        </Collapse>
      ) : null}
    </li>
  );
}

function ProcessItemDetailView({ item }: { item: SummaryItem }) {
  const detail = item.detail;
  if (!detail) {
    return null;
  }
  const tc = detail.toolCalling;

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
        <span className="rounded-pill bg-hover px-2 py-0.5 text-fg-soft">{item.behavior}</span>
        {tc?.status ? (
          <span className={cn("rounded-pill px-2 py-0.5", TOOL_STATUS_CLASS[tc.status])}>
            {TOOL_STATUS_LABEL[tc.status]}
          </span>
        ) : null}
        {tc?.name && tc.name !== "assistant_text" ? (
          <span className="truncate font-mono text-[11px] text-muted">{tc.name}</span>
        ) : null}
      </div>

      {detail.thinking?.trim() ? (
        <ThinkingDetailSection
          thinking={detail.thinking}
          nav_points={detail.thinkingNav ?? []}
        />
      ) : null}

      {detail.mainContent?.trim() ? (
        <div>
          <p className="mb-1 text-[11px] font-medium text-muted">输出正文</p>
          <div className="max-h-60 overflow-y-auto rounded-control bg-hover/70 px-2.5 py-2 text-[13px] text-fg">
            <MarkdownContent content={detail.mainContent} />
          </div>
        </div>
      ) : null}

      {tc ? (
        <>
          {tc.intent ? (
            <div>
              <p className="mb-0.5 text-[11px] font-medium text-muted">调用意图</p>
              <p className="break-words text-[12.5px] text-fg">{tc.intent}</p>
            </div>
          ) : null}
          {tc.args !== undefined && tc.args !== null ? (
            <div>
              <p className="mb-1 text-[11px] font-medium text-muted">调用参数</p>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-control bg-hover/70 px-2.5 py-2 font-mono text-[11.5px] text-fg">
                {formatJson(tc.args)}
              </pre>
            </div>
          ) : null}
          {tc.result !== undefined && tc.result !== null ? (
            <div>
              <p className="mb-1 text-[11px] font-medium text-muted">返回结果</p>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-control bg-hover/70 px-2.5 py-2 font-mono text-[11.5px] text-fg">
                {formatJson(tc.result)}
              </pre>
            </div>
          ) : null}
          {tc.errorMessage ? (
            <p className="whitespace-pre-wrap break-words rounded-control bg-danger-soft px-2.5 py-1.5 text-[12px] text-danger">
              {tc.errorMessage}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * 思考原文与过程摘要导航：
 * - 原文按原样渲染，不做任何删改或拆块；
 * - 过程思考摘要作为导航锚点，点击直接滚动定位到对应原文位置（通过零宽锚点实现，不改动文本复制内容）。
 */
function ThinkingDetailSection({
  thinking,
  nav_points,
}: {
  thinking: string;
  nav_points: ThinkingNavPoint[];
}) {
  const scroll_ref = useRef<HTMLParagraphElement | null>(null);
  const anchor_refs = useRef<Record<string, HTMLSpanElement | null>>({});
  const [active_nav_id, setActiveNavId] = useState<string | null>(null);

  const slices = splitThinkingByNavOffsets(thinking, nav_points);

  function jumpToNav(nav: ThinkingNavPoint): void {
    setActiveNavId(nav.id);
    const container = scroll_ref.current;
    const anchor = anchor_refs.current[nav.id];
    if (!container || !anchor) {
      return;
    }
    const container_rect = container.getBoundingClientRect();
    const anchor_rect = anchor.getBoundingClientRect();
    const target_top = Math.max(
      0,
      container.scrollTop + (anchor_rect.top - container_rect.top) - 8,
    );
    container.scrollTo({ top: target_top, behavior: "smooth" });
  }

  return (
    <div className="flex flex-col gap-2">
      {nav_points.length > 0 ? (
        <div>
          <p className="mb-1 text-[11px] font-medium text-muted">思考导航</p>
          <div className="flex flex-wrap gap-1.5">
            {nav_points.map((nav, index) => {
              const is_active = active_nav_id === nav.id;
              return (
                <button
                  key={nav.id}
                  type="button"
                  onClick={() => jumpToNav(nav)}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1 rounded-pill px-2 py-0.5 text-[11.5px] transition-colors",
                    is_active
                      ? "bg-accent-soft text-accent"
                      : "bg-hover text-fg-soft hover:text-fg",
                  )}
                >
                  <span className="shrink-0 tabular-nums opacity-70">{index + 1}</span>
                  <span className="truncate">{nav.text}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div>
        <p className="mb-1 text-[11px] font-medium text-muted">思考原文</p>
        <p
          ref={scroll_ref}
          className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-control bg-hover/70 px-2.5 py-2 text-[12.5px] leading-[1.7] text-fg-soft"
        >
          {slices.map((slice, idx) => (
            <span key={`s-${idx}`}>
              {slice.navIds.map((nav_id) => (
                <span
                  key={nav_id}
                  ref={(el) => {
                    anchor_refs.current[nav_id] = el;
                  }}
                  aria-hidden="true"
                />
              ))}
              {slice.text}
            </span>
          ))}
        </p>
      </div>
    </div>
  );
}

function splitThinkingByNavOffsets(
  thinking: string,
  nav_points: ThinkingNavPoint[],
): { navIds: string[]; text: string }[] {
  if (nav_points.length === 0) {
    return [{ navIds: [], text: thinking }];
  }
  const chars = Array.from(thinking);
  const offset_map = new Map<number, string[]>();
  for (const nav of nav_points) {
    const clamped = Math.min(chars.length, Math.max(0, nav.charOffset));
    const list = offset_map.get(clamped);
    if (list) {
      list.push(nav.id);
    } else {
      offset_map.set(clamped, [nav.id]);
    }
  }
  const offsets = Array.from(offset_map.keys()).sort((a, b) => a - b);
  const boundaries = Array.from(new Set([0, ...offsets, chars.length])).sort((a, b) => a - b);
  const result: { navIds: string[]; text: string }[] = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    result.push({
      navIds: offset_map.get(start) ?? [],
      text: chars.slice(start, end).join(""),
    });
  }
  const end_nav_ids = offset_map.get(chars.length);
  if (end_nav_ids && end_nav_ids.length > 0) {
    result.push({ navIds: end_nav_ids, text: "" });
  }
  return result;
}

function formatJson(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
