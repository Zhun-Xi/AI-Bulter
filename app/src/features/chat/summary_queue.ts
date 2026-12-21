import { useEffect, useRef, useState } from "react";
import type { SummaryItem } from "@/types/domain";

/** 切换动画与单条摘要等待换入的最大生命周期（毫秒）。 */
export const MAX_SUMMARY_SWAP_MS = 300;

export interface SummaryQueueOptions {
  /** 单条摘要切换动画的最长驻留周期（毫秒），默认且上限 300ms。 */
  minShowMs?: number;
  /** 本轮结束时若当前条未满切换周期，是否立即隐藏（默认 true）。 */
  hideImmediatelyOnRoundEnd?: boolean;
}

export interface SummaryQueueSnapshot {
  visible: boolean;
  current: SummaryItem | null;
  previous: SummaryItem | null;
  transitionKey: number;
}

/**
 * 动态行为摘要队列调度器（非阻塞异步定时器实现）。
 *
 * 规则：
 * 1. 每条真实摘要以切换动画最大生命周期（默认且上限 300ms）为节奏控制，周期内新元素入队不打断当前过渡；
 * 2. 满周期后队列有下一项则立刻切换并递增 `transitionKey` 触发旧→新过渡动画；
 * 3. 队列为空则保持最后一条/等待态，继续监听新元素追加；
 * 4. 初始占位项不锁周期，首个真实摘要到达后立刻过渡展示；
 * 5. 本轮结束按配置立即隐藏或等当前周期收口后隐藏，并按 `roundId` 严格隔离。
 */
export class SummaryQueueController {
  private readonly roundId: string;
  private readonly minShowMs: number;
  private readonly hideImmediatelyOnRoundEnd: boolean;
  private readonly onChange: (snapshot: SummaryQueueSnapshot) => void;

  private queue: SummaryItem[] = [];
  private seenIds = new Set<string>();
  private current: SummaryItem | null = null;
  private previous: SummaryItem | null = null;
  private isPlaceholder = false;
  private isLocked = false;
  private roundActive = false;
  private visible = false;
  private transitionKey = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    round_id: string,
    options: SummaryQueueOptions,
    on_change: (snapshot: SummaryQueueSnapshot) => void,
  ) {
    this.roundId = round_id;
    this.minShowMs = Math.min(
      MAX_SUMMARY_SWAP_MS,
      Math.max(0, options.minShowMs ?? MAX_SUMMARY_SWAP_MS),
    );
    this.hideImmediatelyOnRoundEnd = options.hideImmediatelyOnRoundEnd ?? true;
    this.onChange = on_change;
  }

  startRound(): void {
    if (this.disposed) {
      return;
    }
    this.roundActive = true;
    this.visible = true;
    if (!this.current) {
      this.isPlaceholder = true;
      this.current = {
        id: `__waiting__${this.roundId}`,
        roundId: this.roundId,
        text: "正在思考…",
        behavior: "思考",
        icon: "brain",
        source: "thinking_summary",
        createdAt: Date.now(),
      };
    }
    this.emit();
    this.pump();
  }

  enqueue(item: SummaryItem): void {
    if (this.disposed || item.roundId !== this.roundId) {
      return;
    }
    if (this.seenIds.has(item.id)) {
      // 同 id 的条目发生更新（如连续思考段更新过程摘要/最终完整思维链摘要或 detail 补全）：
      // 若文本未变仅静默同步；若文本变更则按切换节奏平滑过渡，避免异常重复条目。
      if (this.current && this.current.id === item.id) {
        const text_changed = this.current.text !== item.text;
        if (!text_changed) {
          this.current = item;
          this.emit();
          return;
        }
        if (!this.roundActive) {
          return;
        }
        if (!this.isLocked || this.isPlaceholder) {
          this.applyTransition(item);
        } else {
          const queued_idx = this.queue.findIndex((queued) => queued.id === item.id);
          if (queued_idx >= 0) {
            this.queue[queued_idx] = item;
          } else {
            this.queue.unshift(item);
          }
        }
      } else {
        this.queue = this.queue.map((queued) => (queued.id === item.id ? item : queued));
      }
      return;
    }
    this.seenIds.add(item.id);
    if (!this.roundActive) {
      return;
    }
    this.queue.push(item);
    this.pump();
  }

  endRound(): void {
    if (this.disposed) {
      return;
    }
    this.roundActive = false;
    this.queue = [];
    if (this.hideImmediatelyOnRoundEnd || !this.isLocked || this.isPlaceholder) {
      this.clearTimer();
      this.isLocked = false;
      this.visible = false;
      this.emit();
    }
    // 否则保持可见直到当前 3s 计时结束，在 timer 回调中收尾隐藏。
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.queue = [];
  }

  private pump(): void {
    if (this.disposed || !this.roundActive) {
      return;
    }
    // 当前条尚未满周期（且非初始占位）：不打断。
    if (this.isLocked && !this.isPlaceholder) {
      return;
    }
    const next = this.queue.shift();
    if (!next) {
      return;
    }
    this.applyTransition(next);
  }

  private applyTransition(next: SummaryItem): void {
    this.clearTimer();
    this.previous = this.current;
    this.current = next;
    this.isPlaceholder = false;
    this.visible = true;
    this.isLocked = true;
    this.transitionKey += 1;
    this.emit();

    this.timer = setTimeout(() => {
      this.timer = null;
      this.isLocked = false;
      if (this.disposed) {
        return;
      }
      if (!this.roundActive) {
        this.visible = false;
        this.emit();
        return;
      }
      this.pump();
    }, this.minShowMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private emit(): void {
    if (this.disposed) {
      return;
    }
    this.onChange({
      visible: this.visible,
      current: this.current,
      previous: this.previous,
      transitionKey: this.transitionKey,
    });
  }
}

const EMPTY_SNAPSHOT: SummaryQueueSnapshot = {
  visible: false,
  current: null,
  previous: null,
  transitionKey: 0,
};

/**
 * 绑定单轮过程摘要数组与调度器生命周期：
 * - `round_id` 变更自动销毁旧调度器，彻底杜绝跨轮串扰；
 * - 增量入队新摘要，按 `minShowMs` 节奏平滑轮播；
 * - 本轮结束自动收口隐藏。
 */
export function useSummaryQueue(
  round_id: string | null,
  items: SummaryItem[],
  is_round_active: boolean,
  options: SummaryQueueOptions = {},
): SummaryQueueSnapshot {
  const min_show_ms = Math.min(
    MAX_SUMMARY_SWAP_MS,
    Math.max(0, options.minShowMs ?? MAX_SUMMARY_SWAP_MS),
  );
  const hide_immediately = options.hideImmediatelyOnRoundEnd ?? true;

  const [snapshot, setSnapshot] = useState<SummaryQueueSnapshot>(EMPTY_SNAPSHOT);
  const controller_ref = useRef<SummaryQueueController | null>(null);
  const bound_round_ref = useRef<string | null>(null);

  useEffect(() => {
    controller_ref.current?.dispose();
    controller_ref.current = null;
    bound_round_ref.current = round_id;

    if (!round_id) {
      setSnapshot(EMPTY_SNAPSHOT);
      return;
    }

    const controller = new SummaryQueueController(
      round_id,
      { minShowMs: min_show_ms, hideImmediatelyOnRoundEnd: hide_immediately },
      (next) => setSnapshot(next),
    );
    controller_ref.current = controller;

    return () => {
      controller.dispose();
      if (controller_ref.current === controller) {
        controller_ref.current = null;
      }
    };
  }, [round_id, min_show_ms, hide_immediately]);

  useEffect(() => {
    const controller = controller_ref.current;
    if (!controller || !round_id) {
      return;
    }
    if (is_round_active) {
      controller.startRound();
    } else {
      controller.endRound();
    }
  }, [round_id, is_round_active]);

  useEffect(() => {
    const controller = controller_ref.current;
    if (!controller || !round_id || bound_round_ref.current !== round_id) {
      return;
    }
    for (const item of items) {
      controller.enqueue(item);
    }
  }, [round_id, items]);

  return snapshot;
}
