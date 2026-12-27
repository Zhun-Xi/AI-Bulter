import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { get_message_flight_snapshot } from "@/features/chat/message_flight";
import {
  animate_scroll_to_bottom,
  create_bottom_scroll_follower,
  type BottomScrollFollowerHandle,
  type SmoothScrollHandle,
} from "@/features/chat/smooth_scroll";

const OVERSCAN_ITEMS = 4;
const LOAD_OLDER_THRESHOLD_PX = 400;
const NEAR_BOTTOM_THRESHOLD_PX = 96;
/** 主动向上滚动离开底部时的贴底容差：一旦向上滚离超过该值即解除贴底跟随，避免被拉回底部。 */
const SCROLL_UP_DETACH_BOTTOM_PX = 12;
const DEFAULT_ESTIMATED_HEIGHT_PX = 120;
const MAX_SYNC_LAYOUT_PASSES = 8;
const MAX_REVEAL_RETRIES = 4;

/** 前缀和树：测量高度变化后 O(log n) 更新偏移，避免每帧 O(n) 重算。 */
class FenwickTree {
  readonly size: number;
  private readonly tree: number[];

  constructor(size: number) {
    this.size = size;
    this.tree = new Array<number>(size + 1).fill(0);
  }

  add(index: number, delta: number): void {
    if (index < 0 || index >= this.size) {
      return;
    }
    for (let cursor = index + 1; cursor <= this.size; cursor += cursor & -cursor) {
      this.tree[cursor] += delta;
    }
  }

  /** 前 count 项的偏移总和（0..count-1）。 */
  prefix(count: number): number {
    const clamped = Math.max(0, Math.min(this.size, count));
    let total = 0;
    for (let cursor = clamped; cursor > 0; cursor -= cursor & -cursor) {
      total += this.tree[cursor];
    }
    return total;
  }

  /** 第 index 项的起始偏移。 */
  offset(index: number): number {
    return this.prefix(index);
  }

  /** 返回第一个“尾部超过 offset”的项下标；offset 超出总高时返回 size。 */
  lowerBound(offset: number): number {
    if (this.size === 0) {
      return 0;
    }
    let index = 0;
    let remaining = offset;
    let bit = 1;
    while ((bit << 1) <= this.size) {
      bit <<= 1;
    }
    for (; bit > 0; bit >>= 1) {
      const next = index + bit;
      if (next <= this.size && this.tree[next] <= remaining) {
        index = next;
        remaining -= this.tree[next];
      }
    }
    return index;
  }
}

export interface HistoryVirtualListProps<T extends { key: string }> {
  items: T[];
  render_item: (item: T) => ReactNode;
  estimate_height?: (item: T, index: number) => number;
  scroll_ref: RefObject<HTMLDivElement | null>;
  /** 用户自己发送消息后总是滚到底部；递增触发。 */
  scroll_to_bottom_nonce: number;
  has_more_older: boolean;
  is_loading_older: boolean;
  on_load_older: () => void;
  /** 视口顶部第一条实际消息变化时上报（rAF 节流，仅变化时回调）。 */
  on_top_item_change?: (item: T | null) => void;
  /** 根据列表内容宽度广播气泡列宽（与 MessageList 一致）。 */
  on_column_width_change?: (inline_size: number) => void;
  /** 是否在底部使用紧凑间距（如连续批量转正的用户消息）。 */
  is_compact_bottom?: (item: T, index: number) => boolean;
  /** 渲染在虚拟列表底部的非虚拟化尾区（如「待发送」队列）。 */
  footer?: ReactNode;
  /** 尾区内容变化指纹，用于触发贴底平滑跟随。 */
  footer_fingerprint?: string;
  /** 同步给外部（如回底按钮）的平滑滚动占用标记。 */
  is_smooth_scrolling_ref?: RefObject<boolean>;
  /** 平滑滚动启停时通知外部重新同步回底按钮。 */
  on_smooth_scroll_change?: () => void;
}

interface LayoutData {
  tree: FenwickTree;
  heights: number[];
  keys: string[];
  key_index: Map<string, number>;
}

interface VisibleAnchor {
  key: string;
}

interface VirtualRowProps {
  item_key: string;
  top: number;
  compact_bottom: boolean;
  register_row: (key: string, element: HTMLDivElement | null) => void;
  children: ReactNode;
}

/** 独立行壳：用稳定 ref 回调挂接 ResizeObserver，避免列表重渲染时反复 unobserve/observe。 */
function VirtualRow({ item_key, top, compact_bottom, register_row, children }: VirtualRowProps) {
  const ref_callback = useCallback(
    (element: HTMLDivElement | null) => {
      register_row(item_key, element);
    },
    [item_key, register_row],
  );

  return (
    <div
      className="absolute left-0 right-0 top-0"
      style={{ transform: `translate3d(0, ${top}px, 0)` }}
    >
      <div
        data-history-key={item_key}
        ref={ref_callback}
        className={compact_bottom ? "pb-1.5" : "pb-5"}
      >
        {children}
      </div>
    </div>
  );
}

function default_estimate(): number {
  return DEFAULT_ESTIMATED_HEIGHT_PX;
}

function sameRange(
  left: { start: number; end: number },
  right: { start: number; end: number },
): boolean {
  return left.start === right.start && left.end === right.end;
}

/**
 * 自研动态测高虚拟列表：
 * - 只渲染视口附近 + 上下 overscan；未测项用估算高度占位；
 * - 在绘制前同步测量新进入窗口的行，配合 ResizeObserver 与 Fenwick 前缀和增量更新偏移；
 * - 高度变化对应的 scrollTop 补偿与 DOM 偏移更新在同一 useLayoutEffect 中原子提交，消除单帧闪跳；
 * - 顶部加载更早页基于实时 scrollTop 与已提交布局恢复阅读锚点，并在渲染期平移窗口避免可见行卸载重挂；
 * - 贴底时追加/流式增长自动跟随，非贴底不抢滚动；用户发送后强制落底；
 * - 初始进入在隐藏态收敛全部底部实测高度与可见窗口后再落底显示，避免从顶部闪跳或停在半途。
 */
export function HistoryVirtualList<T extends { key: string }>({
  items,
  render_item,
  estimate_height,
  scroll_ref,
  scroll_to_bottom_nonce,
  has_more_older,
  is_loading_older,
  on_load_older,
  on_top_item_change,
  on_column_width_change,
  is_compact_bottom,
  footer = null,
  footer_fingerprint = "",
  is_smooth_scrolling_ref,
  on_smooth_scroll_change,
}: HistoryVirtualListProps<T>) {
  const [range, setRange] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [is_revealed, setRevealed] = useState(false);
  const [layout_tick, setLayoutTick] = useState(0);

  const measured_heights_ref = useRef<Map<string, number>>(new Map());
  const row_elements_ref = useRef<Map<string, HTMLDivElement>>(new Map());
  const observer_ref = useRef<ResizeObserver | null>(null);
  const revealed_ref = useRef(false);
  const has_positioned_ref = useRef(false);
  const near_bottom_ref = useRef(true);
  const force_bottom_ref = useRef(false);
  const pending_bottom_pin_ref = useRef(false);
  const pending_scroll_delta_ref = useRef(0);
  const anchor_ref = useRef<VisibleAnchor | null>(null);
  const committed_layout_ref = useRef<LayoutData | null>(null);
  const last_programmatic_scroll_top_ref = useRef<number | null>(null);
  const last_scroll_top_ref = useRef(0);
  const sync_layout_passes_ref = useRef(0);
  const reveal_retries_ref = useRef(0);
  const scroll_frame_ref = useRef(0);
  const settle_frame_ref = useRef(0);
  const wrapper_ref = useRef<HTMLDivElement | null>(null);
  const smooth_scroll_ref = useRef<SmoothScrollHandle | null>(null);
  const follower_ref = useRef<BottomScrollFollowerHandle | null>(null);
  const smooth_bottom_pending_ref = useRef(false);
  const last_settled_target_ref = useRef<string | null>(null);
  const last_nonce_ref = useRef(scroll_to_bottom_nonce);
  const last_reported_key_ref = useRef<string | null>(null);
  const mounted_ref = useRef(true);

  const estimate = estimate_height ?? default_estimate;

  const items_ref = useRef(items);
  items_ref.current = items;
  const latest_props_ref = useRef({
    has_more_older,
    is_loading_older,
    on_load_older,
    on_top_item_change,
    on_column_width_change,
    on_smooth_scroll_change,
  });
  latest_props_ref.current = {
    has_more_older,
    is_loading_older,
    on_load_older,
    on_top_item_change,
    on_column_width_change,
    on_smooth_scroll_change,
  };

  const sync_smooth_flag = useCallback((): void => {
    const active =
      smooth_scroll_ref.current !== null ||
      (follower_ref.current?.is_running() ?? false);
    if (is_smooth_scrolling_ref) {
      (is_smooth_scrolling_ref as { current: boolean }).current = active;
    }
    latest_props_ref.current.on_smooth_scroll_change?.();
  }, [is_smooth_scrolling_ref]);

  const ensure_follower = useCallback((): BottomScrollFollowerHandle | null => {
    const scroll_el = scroll_ref.current;
    if (!scroll_el) {
      return null;
    }
    if (!follower_ref.current) {
      follower_ref.current = create_bottom_scroll_follower(scroll_el, {
        on_active_change: () => {
          sync_smooth_flag();
        },
      });
    }
    return follower_ref.current;
  }, [scroll_ref, sync_smooth_flag]);

  // 项集合变化时按缓存实测高度重建前缀和；同键内容更新时树结构不变，实测回调增量更新。
  const layout = useMemo<LayoutData>(() => {
    const keys = items.map((item) => item.key);
    const key_index = new Map<string, number>();
    const heights = new Array<number>(items.length);
    const tree = new FenwickTree(items.length);
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      key_index.set(item.key, index);
      const measured = measured_heights_ref.current.get(item.key);
      const height = measured ?? Math.max(24, estimate(item, index));
      heights[index] = height;
      tree.add(index, height);
    }
    return { tree, heights, keys, key_index };
  }, [items, estimate]);
  const layout_ref = useRef(layout);
  layout_ref.current = layout;

  /** 读取外层 wrapper 的顶部内边距，得到列表原点在 scroll 容器中的偏移（不受 transform 动画影响）。 */
  function read_list_top_offset(): number {
    const wrapper = wrapper_ref.current;
    if (!wrapper) {
      return 0;
    }
    const padding_top = Number.parseFloat(window.getComputedStyle(wrapper).paddingTop);
    return Number.isFinite(padding_top) ? padding_top : 0;
  }

  /** 程序化写入 scrollTop，并记录期望值供 scroll 事件区分“程序定位”与“用户滚动”。 */
  function set_scroll_top_programmatic(scroll_el: HTMLDivElement, target: number): void {
    const previous = scroll_el.scrollTop;
    const clamped = Math.max(0, target);
    scroll_el.scrollTop = clamped;
    const actual = scroll_el.scrollTop;
    last_scroll_top_ref.current = actual;
    if (Math.abs(actual - previous) >= 0.5) {
      last_programmatic_scroll_top_ref.current = actual;
    }
  }

  function set_range_if_changed(next: { start: number; end: number }): void {
    setRange((previous) => (sameRange(previous, next) ? previous : next));
  }

  function compute_range(
    tree: FenwickTree,
    count: number,
    scroll_top: number,
    client_height: number,
    list_top_offset: number,
  ): { start: number; end: number } {
    if (count === 0) {
      return { start: 0, end: 0 };
    }
    const viewport_start = Math.max(0, scroll_top - list_top_offset);
    const viewport_end = Math.max(0, viewport_start + Math.max(1, client_height) - 1);
    let first = tree.lowerBound(viewport_start);
    if (first >= count) {
      first = count - 1;
    }
    let last_exclusive = tree.lowerBound(viewport_end) + 1;
    if (last_exclusive <= first) {
      last_exclusive = first + 1;
    }
    return {
      start: Math.max(0, first - OVERSCAN_ITEMS),
      end: Math.min(count, last_exclusive + OVERSCAN_ITEMS),
    };
  }

  function report_top_visible(scroll_top: number): void {
    const current_items = items_ref.current;
    const current_layout = layout_ref.current;
    const on_top_item_change_cb = latest_props_ref.current.on_top_item_change;
    if (!on_top_item_change_cb) {
      return;
    }
    if (current_items.length === 0) {
      if (last_reported_key_ref.current !== null) {
        last_reported_key_ref.current = null;
        on_top_item_change_cb(null);
      }
      return;
    }
    const index = Math.min(
      current_items.length - 1,
      current_layout.tree.lowerBound(Math.max(0, scroll_top)),
    );
    const item = current_items[Math.max(0, index)] ?? null;
    const key = item?.key ?? null;
    if (key === last_reported_key_ref.current) {
      return;
    }
    last_reported_key_ref.current = key;
    on_top_item_change_cb(item);
  }

  function sync_anchor_and_top_report(scroll_el: HTMLDivElement): void {
    const current_items = items_ref.current;
    const current_layout = layout_ref.current;
    const count = current_items.length;
    if (count === 0) {
      return;
    }
    const scroll_top = scroll_el.scrollTop;
    const list_top_offset = read_list_top_offset();
    const first_visible = Math.min(
      count - 1,
      current_layout.tree.lowerBound(Math.max(0, scroll_top - list_top_offset)),
    );
    const first_item = current_items[Math.max(0, first_visible)];
    if (first_item) {
      anchor_ref.current = { key: first_item.key };
    }
    report_top_visible(scroll_top);
  }

  /**
   * 批量测量行高：
   * 1. 先按更新前的 Fenwick 树快照每一项的 old_top，避免同批多行互相污染；
   * 2. 再统一写入前缀和，并只把滚动补偿/贴底需求登记到 ref，留给 useLayoutEffect 在 DOM 高度与
   *    行位移提交后同步落位，彻底消除“scrollTop 先跳、行位移晚一帧跟上”的闪烁。
   */
  function measure_rows(
    targets: Iterable<[string, HTMLDivElement]>,
    scroll_el: HTMLDivElement | null,
  ): boolean {
    const current_layout = layout_ref.current;
    const list_top_offset = read_list_top_offset();
    const list_scroll_top = scroll_el
      ? scroll_el.scrollTop + pending_scroll_delta_ref.current - list_top_offset
      : 0;

    const changes: {
      index: number;
      key: string;
      next_height: number;
      delta: number;
      old_top: number;
    }[] = [];

    for (const [key, element] of targets) {
      const next_height = element.offsetHeight;
      if (!Number.isFinite(next_height) || next_height <= 0) {
        continue;
      }
      const index = current_layout.key_index.get(key);
      if (index === undefined) {
        continue;
      }
      const previous_height = current_layout.heights[index] ?? 0;
      if (Math.abs(next_height - previous_height) < 0.5) {
        measured_heights_ref.current.set(key, next_height);
        continue;
      }
      changes.push({
        index,
        key,
        next_height,
        delta: next_height - previous_height,
        old_top: current_layout.tree.offset(index),
      });
    }

    if (changes.length === 0) {
      return false;
    }

    let above_delta = 0;
    let has_in_or_below_viewport_change = false;
    for (const change of changes) {
      measured_heights_ref.current.set(change.key, change.next_height);
      current_layout.heights[change.index] = change.next_height;
      current_layout.tree.add(change.index, change.delta);
      if (change.old_top < list_scroll_top - 0.5) {
        above_delta += change.delta;
      } else {
        has_in_or_below_viewport_change = true;
      }
    }

    if (!revealed_ref.current || force_bottom_ref.current) {
      pending_bottom_pin_ref.current = true;
    } else if (near_bottom_ref.current && has_in_or_below_viewport_change) {
      pending_bottom_pin_ref.current = true;
    } else if (above_delta !== 0) {
      // 视口上方项变化：即便当前贴底，等量平移 scrollTop 也能保持距底距离不变，
      // 同时避免用户在刚往上滑离底部时被误判贴底而拉回。
      pending_scroll_delta_ref.current += above_delta;
    }

    return true;
  }

  function update_visible_state(scroll_el: HTMLDivElement, allow_load_older: boolean): void {
    const current_items = items_ref.current;
    const current_layout = layout_ref.current;
    const count = current_items.length;
    if (count === 0) {
      return;
    }
    const scroll_top = scroll_el.scrollTop;
    const client_height = scroll_el.clientHeight;
    const list_top_offset = read_list_top_offset();
    const next_range = compute_range(
      current_layout.tree,
      count,
      scroll_top,
      client_height,
      list_top_offset,
    );
    set_range_if_changed(next_range);
    sync_anchor_and_top_report(scroll_el);

    const latest_props = latest_props_ref.current;
    if (
      allow_load_older &&
      revealed_ref.current &&
      latest_props.has_more_older &&
      !latest_props.is_loading_older &&
      scroll_top < LOAD_OLDER_THRESHOLD_PX
    ) {
      latest_props.on_load_older();
    }
  }

  function schedule_scroll_frame(): void {
    if (scroll_frame_ref.current !== 0) {
      return;
    }
    scroll_frame_ref.current = window.requestAnimationFrame(() => {
      scroll_frame_ref.current = 0;
      const scroll_el = scroll_ref.current;
      if (!scroll_el || !mounted_ref.current) {
        return;
      }
      update_visible_state(scroll_el, true);
    });
  }

  function schedule_settle_reveal(): void {
    if (settle_frame_ref.current !== 0) {
      window.cancelAnimationFrame(settle_frame_ref.current);
    }
    settle_frame_ref.current = window.requestAnimationFrame(() => {
      settle_frame_ref.current = 0;
      if (!mounted_ref.current) {
        return;
      }
      const element = scroll_ref.current;
      if (!element) {
        return;
      }
      // 揭示前再兜底复测一次（吸收字体/列宽广播等首帧异步排版变化），未稳定则再等一帧。
      if (
        reveal_retries_ref.current < MAX_REVEAL_RETRIES &&
        measure_rows(row_elements_ref.current.entries(), element)
      ) {
        reveal_retries_ref.current += 1;
        sync_layout_passes_ref.current = 0;
        pending_bottom_pin_ref.current = true;
        setLayoutTick((tick) => tick + 1);
        return;
      }

      set_scroll_top_programmatic(element, element.scrollHeight);
      const next_range = compute_range(
        layout_ref.current.tree,
        items_ref.current.length,
        element.scrollTop,
        element.clientHeight,
        read_list_top_offset(),
      );
      if (
        reveal_retries_ref.current < MAX_REVEAL_RETRIES &&
        !sameRange(range_ref.current, next_range)
      ) {
        reveal_retries_ref.current += 1;
        sync_layout_passes_ref.current = 0;
        setRange(next_range);
        return;
      }

      sync_layout_passes_ref.current = 0;
      near_bottom_ref.current = true;
      revealed_ref.current = true;
      setRevealed(true);
      sync_anchor_and_top_report(element);
    });
  }

  const range_ref = useRef(range);
  range_ref.current = range;

  const measure_batch_ref = useRef<(entries: ResizeObserverEntry[]) => void>(() => {});
  measure_batch_ref.current = (entries: ResizeObserverEntry[]) => {
    const targets: [string, HTMLDivElement][] = [];
    for (const entry of entries) {
      const element = entry.target;
      if (!(element instanceof HTMLDivElement)) {
        continue;
      }
      const key = element.dataset.historyKey;
      if (key) {
        targets.push([key, element]);
      }
    }
    if (targets.length === 0) {
      return;
    }
    if (measure_rows(targets, scroll_ref.current)) {
      setLayoutTick((tick) => tick + 1);
    }
  };

  const register_row = useCallback((key: string, element: HTMLDivElement | null) => {
    const previous = row_elements_ref.current.get(key);
    if (previous && previous !== element) {
      observer_ref.current?.unobserve(previous);
      row_elements_ref.current.delete(key);
    }
    if (element) {
      row_elements_ref.current.set(key, element);
      observer_ref.current?.observe(element);
    }
  }, []);

  // ResizeObserver：观察当前窗口内渲染的行，处理挂载后的异步尺寸变化（流式、图片、编辑等）。
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      measure_batch_ref.current(entries);
    });
    observer_ref.current = observer;
    for (const element of row_elements_ref.current.values()) {
      observer.observe(element);
    }
    return () => {
      observer.disconnect();
      observer_ref.current = null;
    };
  }, []);

  // 滚动 / 视口尺寸变化监听（rAF 合并）。
  useEffect(() => {
    const scroll_el = scroll_ref.current;
    if (!scroll_el) {
      return;
    }
    const handle_scroll = (): void => {
      if (!revealed_ref.current) {
        return;
      }
      const current_top = scroll_el.scrollTop;
      if (
        smooth_scroll_ref.current !== null ||
        (follower_ref.current?.is_running() ?? false)
      ) {
        last_scroll_top_ref.current = current_top;
        near_bottom_ref.current = true;
        schedule_scroll_frame();
        return;
      }
      if (
        last_programmatic_scroll_top_ref.current !== null &&
        Math.abs(current_top - last_programmatic_scroll_top_ref.current) < 1
      ) {
        last_programmatic_scroll_top_ref.current = null;
        return;
      }
      last_programmatic_scroll_top_ref.current = null;

      const scrolled_up = current_top < last_scroll_top_ref.current - 0.5;
      last_scroll_top_ref.current = current_top;

      const distance = scroll_el.scrollHeight - current_top - scroll_el.clientHeight;
      if (scrolled_up) {
        force_bottom_ref.current = false;
        pending_bottom_pin_ref.current = false;
        near_bottom_ref.current = distance <= SCROLL_UP_DETACH_BOTTOM_PX;
      } else {
        near_bottom_ref.current = distance < NEAR_BOTTOM_THRESHOLD_PX;
      }
      schedule_scroll_frame();
    };

    const interrupt_smooth = (): void => {
      if (
        smooth_scroll_ref.current !== null ||
        (follower_ref.current?.is_running() ?? false)
      ) {
        follower_ref.current?.cancel();
        smooth_scroll_ref.current?.cancel();
        smooth_scroll_ref.current = null;
        smooth_bottom_pending_ref.current = false;
        sync_smooth_flag();
      }
    };
    const handle_pointer_down = (event: PointerEvent): void => {
      if (event.target === scroll_el) {
        interrupt_smooth();
      }
    };

    scroll_el.addEventListener("scroll", handle_scroll, { passive: true });
    scroll_el.addEventListener("wheel", interrupt_smooth, { passive: true });
    scroll_el.addEventListener("touchstart", interrupt_smooth, { passive: true });
    scroll_el.addEventListener("pointerdown", handle_pointer_down, { passive: true });
    let resize_observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resize_observer = new ResizeObserver(() => {
        if (revealed_ref.current && near_bottom_ref.current && !smooth_scroll_ref.current) {
          ensure_follower()?.kick();
        }
        schedule_scroll_frame();
      });
      resize_observer.observe(scroll_el);
    } else {
      window.addEventListener("resize", schedule_scroll_frame);
    }
    return () => {
      scroll_el.removeEventListener("scroll", handle_scroll);
      scroll_el.removeEventListener("wheel", interrupt_smooth);
      scroll_el.removeEventListener("touchstart", interrupt_smooth);
      scroll_el.removeEventListener("pointerdown", handle_pointer_down);
      resize_observer?.disconnect();
      window.removeEventListener("resize", schedule_scroll_frame);
      if (scroll_frame_ref.current !== 0) {
        window.cancelAnimationFrame(scroll_frame_ref.current);
        scroll_frame_ref.current = 0;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 布局提交同步：
  // - 初始进入在隐藏态同步测量并收敛到底部最新消息末尾，再安排揭示；
  // - 已揭示后把高度变化补偿 / 贴底落位 / 顶部翻页锚点恢复与 DOM 提交保持在同一帧完成。
  useLayoutEffect(() => {
    const scroll_el = scroll_ref.current;
    const count = items.length;
    if (!scroll_el || count === 0) {
      committed_layout_ref.current = layout;
      return;
    }

    const previous_committed = committed_layout_ref.current;
    const keys_changed =
      !previous_committed ||
      previous_committed.keys.length !== layout.keys.length ||
      previous_committed.keys.some((key, index) => key !== layout.keys[index]);

    // 1. 初次定位：直接定位到底部并挂载底部窗口。
    if (!has_positioned_ref.current) {
      has_positioned_ref.current = true;
      near_bottom_ref.current = true;
      force_bottom_ref.current = false;
      pending_bottom_pin_ref.current = true;
      smooth_bottom_pending_ref.current = false;
      pending_scroll_delta_ref.current = 0;
      sync_layout_passes_ref.current = 0;
      reveal_retries_ref.current = 0;
      committed_layout_ref.current = layout;

      set_scroll_top_programmatic(scroll_el, scroll_el.scrollHeight);
      const initial_range = compute_range(
        layout.tree,
        count,
        scroll_el.scrollTop,
        scroll_el.clientHeight,
        read_list_top_offset(),
      );
      set_range_if_changed(initial_range);
      schedule_settle_reveal();
      return;
    }

    // 2. 初始收敛态（仍隐藏）：同步测量所有已挂载底部行，更新总高并贴底，
    //    若底部行较矮导致上方露出未测行则继续挂载测量，直到彻底稳定再安排揭示。
    if (!revealed_ref.current) {
      committed_layout_ref.current = layout;
      pending_bottom_pin_ref.current = false;
      smooth_bottom_pending_ref.current = false;
      pending_scroll_delta_ref.current = 0;

      if (sync_layout_passes_ref.current < MAX_SYNC_LAYOUT_PASSES) {
        if (measure_rows(row_elements_ref.current.entries(), scroll_el)) {
          sync_layout_passes_ref.current += 1;
          pending_bottom_pin_ref.current = true;
          setLayoutTick((tick) => tick + 1);
          return;
        }
      }

      set_scroll_top_programmatic(scroll_el, scroll_el.scrollHeight);
      const next_range = compute_range(
        layout.tree,
        count,
        scroll_el.scrollTop,
        scroll_el.clientHeight,
        read_list_top_offset(),
      );
      if (
        !sameRange(range, next_range) &&
        sync_layout_passes_ref.current < MAX_SYNC_LAYOUT_PASSES
      ) {
        sync_layout_passes_ref.current += 1;
        setRange(next_range);
        return;
      }

      schedule_settle_reveal();
      return;
    }

    // 3. 已揭示态：先消费本次 DOM 提交对应的滚动位置修正（此时 scrollHeight 与各行 top 均已最新）。
    const is_flight_scrolling = smooth_scroll_ref.current !== null;
    const is_follower_running = follower_ref.current?.is_running() ?? false;
    if (
      force_bottom_ref.current ||
      pending_bottom_pin_ref.current ||
      (keys_changed && (near_bottom_ref.current || is_flight_scrolling || is_follower_running))
    ) {
      force_bottom_ref.current = false;
      pending_bottom_pin_ref.current = false;
      pending_scroll_delta_ref.current = 0;
      committed_layout_ref.current = layout;
      // 普通发送消息后的贴底：与消息飞行同步平滑滚动；
      // 其余贴底（待发送入队/出队、批量转正、流式撑高）走指数平滑跟随，速度连续不卡顿。
      const flight = get_message_flight_snapshot();
      const target_id = flight?.variant === "sent" ? flight.target_node_id : null;
      const is_send_pin = Boolean(
        target_id && items_ref.current.some((item) => item.key === target_id),
      );
      if (is_flight_scrolling && is_send_pin && target_id !== null) {
        // 平滑滚动已在进行：新节点稍后挂载并认领时只登记目标，不重启动画。
        last_settled_target_ref.current = target_id;
      }
      const should_start_flight_scroll =
        !is_flight_scrolling &&
        is_send_pin &&
        target_id !== null &&
        last_settled_target_ref.current !== target_id;
      if (should_start_flight_scroll) {
        smooth_bottom_pending_ref.current = false;
        last_settled_target_ref.current = target_id;
        follower_ref.current?.cancel();
        smooth_scroll_ref.current?.cancel();
        const release_flight_scroll = (): void => {
          if (smooth_scroll_ref.current === handle) {
            smooth_scroll_ref.current = null;
          }
          sync_smooth_flag();
        };
        const handle = animate_scroll_to_bottom(scroll_el, {
          on_finish: release_flight_scroll,
          on_cancel: release_flight_scroll,
        });
        smooth_scroll_ref.current = handle;
        sync_smooth_flag();
        near_bottom_ref.current = true;
      } else if (!is_flight_scrolling) {
        smooth_bottom_pending_ref.current = false;
        near_bottom_ref.current = true;
        ensure_follower()?.kick();
      }
    } else if (keys_changed && previous_committed) {
      // 顶部加载更早页 / 删除导致项集合变化：基于此刻实时 scrollTop 与上一份已提交布局恢复锚点。
      const pending_delta = pending_scroll_delta_ref.current;
      pending_scroll_delta_ref.current = 0;
      const list_top_offset = read_list_top_offset();
      const prev_list_scroll = scroll_el.scrollTop + pending_delta - list_top_offset;
      const prev_count = previous_committed.keys.length;
      if (prev_count > 0) {
        const prev_anchor_index = Math.min(
          prev_count - 1,
          previous_committed.tree.lowerBound(Math.max(0, prev_list_scroll)),
        );
        const anchor_key = previous_committed.keys[prev_anchor_index];
        const prev_anchor_top = previous_committed.tree.offset(prev_anchor_index);
        const offset_from_anchor = prev_list_scroll - prev_anchor_top;

        let target_index = layout.key_index.get(anchor_key);
        if (target_index === undefined) {
          for (let cursor = prev_anchor_index + 1; cursor < prev_count; cursor += 1) {
            const candidate = layout.key_index.get(previous_committed.keys[cursor]);
            if (candidate !== undefined) {
              target_index = candidate;
              break;
            }
          }
        }
        if (target_index !== undefined) {
          const next_anchor_top = layout.tree.offset(target_index);
          const next_scroll_top = Math.max(
            0,
            list_top_offset + next_anchor_top + offset_from_anchor,
          );
          set_scroll_top_programmatic(scroll_el, next_scroll_top);
        } else {
          const max_scroll = Math.max(0, scroll_el.scrollHeight - scroll_el.clientHeight);
          set_scroll_top_programmatic(scroll_el, Math.min(scroll_el.scrollTop, max_scroll));
        }
      }
      committed_layout_ref.current = layout;
    } else {
      committed_layout_ref.current = layout;
      if (pending_scroll_delta_ref.current !== 0) {
        const delta = pending_scroll_delta_ref.current;
        pending_scroll_delta_ref.current = 0;
        set_scroll_top_programmatic(scroll_el, Math.max(0, scroll_el.scrollTop + delta));
      }
    }

    // 4. 绘制前同步测量当前窗口内新挂载的行，避免估算高度到真实高度之间闪一帧。
    if (sync_layout_passes_ref.current < MAX_SYNC_LAYOUT_PASSES) {
      if (measure_rows(row_elements_ref.current.entries(), scroll_el)) {
        sync_layout_passes_ref.current += 1;
        setLayoutTick((tick) => tick + 1);
        return;
      }
    }

    // 5. 校正可见窗口并同步锚点与顶栏标题。
    const next_range = compute_range(
      layout.tree,
      count,
      scroll_el.scrollTop,
      scroll_el.clientHeight,
      read_list_top_offset(),
    );
    if (
      !sameRange(range, next_range) &&
      sync_layout_passes_ref.current < MAX_SYNC_LAYOUT_PASSES
    ) {
      sync_layout_passes_ref.current += 1;
      setRange(next_range);
      return;
    }

    sync_layout_passes_ref.current = 0;
    sync_anchor_and_top_report(scroll_el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, layout, layout_tick, range.start, range.end, scroll_ref]);

  // 用户发送消息后（或 shell 请求）总是落底。
  useLayoutEffect(() => {
    if (scroll_to_bottom_nonce === last_nonce_ref.current) {
      return;
    }
    last_nonce_ref.current = scroll_to_bottom_nonce;
    force_bottom_ref.current = true;
    pending_bottom_pin_ref.current = true;
    smooth_bottom_pending_ref.current = true;
    near_bottom_ref.current = true;
    if (has_positioned_ref.current) {
      setLayoutTick((tick) => tick + 1);
    }
  }, [scroll_to_bottom_nonce]);

  // 尾区（待发送队列）内容变化时平滑跟底。
  useLayoutEffect(() => {
    if (
      !revealed_ref.current ||
      !near_bottom_ref.current ||
      smooth_scroll_ref.current !== null
    ) {
      return;
    }
    ensure_follower()?.kick();
  }, [footer_fingerprint, ensure_follower]);

  // 列宽广播 + wrapper 尺寸变化（含输入栏 clearance 与待发送队列变化）贴底跟随。
  useEffect(() => {
    const wrapper = wrapper_ref.current;
    if (!wrapper || typeof ResizeObserver === "undefined") {
      return;
    }
    let last_inline_size = -1;
    const observer = new ResizeObserver((entries) => {
      const inline_size = entries[0]?.contentBoxSize?.[0]?.inlineSize;
      if (
        typeof inline_size === "number" &&
        (last_inline_size < 0 || Math.abs(inline_size - last_inline_size) >= 0.5)
      ) {
        last_inline_size = inline_size;
        latest_props_ref.current.on_column_width_change?.(inline_size);
      }
      const scroll_el = scroll_ref.current;
      if (
        scroll_el &&
        revealed_ref.current &&
        near_bottom_ref.current &&
        !smooth_scroll_ref.current &&
        !(follower_ref.current?.is_running() ?? false)
      ) {
        ensure_follower()?.kick();
      }
    });
    observer.observe(wrapper);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ensure_follower]);

  useEffect(() => {
    mounted_ref.current = true;
    if (has_positioned_ref.current && !revealed_ref.current) {
      schedule_settle_reveal();
    }
    return () => {
      mounted_ref.current = false;
      if (settle_frame_ref.current !== 0) {
        window.cancelAnimationFrame(settle_frame_ref.current);
        settle_frame_ref.current = 0;
      }
      if (scroll_frame_ref.current !== 0) {
        window.cancelAnimationFrame(scroll_frame_ref.current);
        scroll_frame_ref.current = 0;
      }
      smooth_scroll_ref.current?.cancel();
      smooth_scroll_ref.current = null;
      follower_ref.current?.cancel();
      follower_ref.current = null;
      sync_smooth_flag();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 项数量为 0 时清掉顶部上报；页面侧渲染空态。
  useEffect(() => {
    if (items.length === 0 && last_reported_key_ref.current !== null) {
      last_reported_key_ref.current = null;
      on_top_item_change?.(null);
    }
  }, [items.length, on_top_item_change]);

  // 顶部加载更早页时，在本次渲染期直接按锚点键平移渲染窗口，避免当前屏幕可见行先被卸载再重挂。
  let render_start = range.start;
  let render_end = range.end;
  const committed = committed_layout_ref.current;
  if (
    committed &&
    committed !== layout &&
    has_positioned_ref.current &&
    revealed_ref.current &&
    !force_bottom_ref.current &&
    !near_bottom_ref.current &&
    items.length > 0 &&
    range.end > range.start
  ) {
    const probe_key =
      anchor_ref.current?.key ??
      committed.keys[Math.min(committed.keys.length - 1, range.start)];
    if (probe_key !== undefined) {
      const old_idx = committed.key_index.get(probe_key);
      const new_idx = layout.key_index.get(probe_key);
      if (old_idx !== undefined && new_idx !== undefined && new_idx !== old_idx) {
        const shift = new_idx - old_idx;
        render_start = range.start + shift;
        render_end = range.end + shift;
      }
    }
  }

  if (
    committed &&
    committed !== layout &&
    has_positioned_ref.current &&
    revealed_ref.current &&
    (near_bottom_ref.current || force_bottom_ref.current) &&
    items.length > committed.keys.length &&
    render_end >= committed.keys.length
  ) {
    // 贴底时底部新追加消息（普通发送或批量转正）：首帧直接纳入渲染窗口，
    // 避免多等一轮 setRange 才挂载新用户气泡导致飞行认领 / FLIP 延迟。
    render_end = items.length;
  }

  const visible_items: { item: T; index: number; top: number }[] = [];
  const start = Math.max(0, Math.min(items.length, render_start));
  const end = Math.max(start, Math.min(items.length, render_end));
  for (let index = start; index < end; index += 1) {
    const item = items[index];
    if (!item) {
      continue;
    }
    visible_items.push({
      item,
      index,
      top: layout.tree.offset(index),
    });
  }
  const total_height = layout.tree.prefix(items.length);

  const wrapper_class =
    "mx-auto w-full max-w-[780px] px-3 pb-[calc(var(--chat-composer-clearance,84px)+12px)] pt-[calc(16px+var(--page-header-offset))] md:px-6 md:pb-[calc(var(--chat-composer-clearance,96px)+24px)] md:pt-[calc(24px+var(--page-header-offset))]";

  return (
    <div
      ref={wrapper_ref}
      className={wrapper_class}
      style={{
        opacity: is_revealed ? 1 : 0,
        overflowAnchor: "none",
        // 初次贴底测量完成后渐显，而不是从 opacity 0 瞬间跳成 1（减少动态效果时由全局 token 压到近 0ms）。
        transitionProperty: "opacity",
        transitionDuration: "var(--duration-quick)",
        transitionTimingFunction: "var(--ease-out)",
      }}
      aria-hidden={is_revealed ? undefined : true}
    >
      <div className="relative w-full" style={{ height: total_height }}>
        {visible_items.map(({ item, index, top }) => (
          <VirtualRow
            key={item.key}
            item_key={item.key}
            top={top}
            compact_bottom={Boolean(is_compact_bottom?.(item, index))}
            register_row={register_row}
          >
            {render_item(item)}
          </VirtualRow>
        ))}
      </div>
      {footer}
    </div>
  );
}
