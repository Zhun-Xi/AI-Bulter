import { useEffect, useRef } from "react";

/**
 * 起手判定（任意处右滑版）。
 *
 * 手机整屏都能起手，误触代价比「只有左缘」高得多，所以方向锁更严：
 * 横向位移先过 16px，且必须明显大于纵向位移（1.25 倍），才判定为横滑。
 */
const HORIZONTAL_SLOP = 16;
const VERTICAL_DOMINANCE = 1.25;
/** 松手吸附：位移取「抽屉宽度 35%」与 88px 的较小值，短抽屉也够得着。 */
const OPEN_THRESHOLD_RATIO = 0.35;
const OPEN_THRESHOLD_MAX_PX = 88;
/** 快速轻扫（px/ms）时忽略位移阈值，直接按方向判定。 */
const FLING_VELOCITY = 0.35;
/**
 * 最左侧这条窄带留给系统返回手势（Android 手势导航的边缘区）。
 * 从这里起手一律不管，避免和「右滑返回」抢。
 */
const SYSTEM_EDGE_GUARD_PX = 24;
/** 抽屉已打开时，左滑超过这个距离才允许关闭。 */
const CLOSE_SLOP = 24;

/** 手势目标上不该起手滑动的元素：输入、可选中文本、显式标注的区域。 */
const EXCLUDED_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable='true']",
  "pre",
  "[data-no-swipe]",
  "[data-swipe-exempt]",
  "[role='slider']",
].join(",");

/**
 * 打开中的浮层（弹窗、菜单、下拉面板）。
 *
 * 不用返回栈的计数：抽屉自身也在栈里，会把「左滑关闭」一起禁掉。
 * 直接看 DOM 最稳——浮层在打开期间一定存在于文档中。
 */
const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"]';

export interface UseSwipeDrawerOptions {
  /** 是否启用手势：窄屏 + 对话页 + 没有打开中的浮层。 */
  enabled: boolean;
  /** 抽屉是否已打开；打开时手势改为「左滑关闭」。 */
  is_open: boolean;
  /** 抽屉真实宽度；用于计算吸附阈值。 */
  drawer_width: number;
  /** 拖拽过程中的实时位移：0 表示完全关，drawer_width 表示完全开。 */
  on_progress: (offset: number) => void;
  /** 松手后的吸附结果：true = 打开，false = 关闭。 */
  on_settle: (open: boolean) => void;
}

/**
 * 在内容区任意位置右滑拉出侧栏抽屉；抽屉打开后左滑关闭。
 *
 * 为什么不在屏幕左缘判断：Android 手势导航把屏幕最左侧划给了系统「返回」，
 * SystemUI 会在横滑超过 touch slop 后直接 pilfer 掉指针，前端只会收到
 * pointercancel —— 所以「任意处右滑」才是可靠方案。
 *
 * 交互契约：
 * - 起手先判主方向，纵向占优立即放手，页面照常滚动；
 * - 只认主指针，且不落在输入框/可选文本上；
 * - 拖拽期间只写 transform，不改布局；
 * - pointercancel（来电、系统手势、页面切换）必须把位移归零，
 *   否则抽屉会卡在半开预览。
 */
export function useSwipeDrawer({
  enabled,
  is_open,
  drawer_width,
  on_progress,
  on_settle,
}: UseSwipeDrawerOptions): void {
  // 回调放进 ref：订阅只建立一次，避免每次渲染重绑监听。
  const latest = useRef({ is_open, drawer_width, on_progress, on_settle });
  latest.current = { is_open, drawer_width, on_progress, on_settle };

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let tracking = false;
    let decided = false;
    let start_x = 0;
    let start_y = 0;
    let start_time = 0;
    let last_offset = 0;
    /** 本次手势是「打开」还是「关闭」；由起手时的抽屉状态决定。 */
    let direction: "open" | "close" = "open";

    function reset(): void {
      tracking = false;
      decided = false;
      last_offset = 0;
    }

    /** 放弃本次手势并清掉已经写出去的位移。 */
    function abort(): void {
      const had_offset = last_offset > 0;
      reset();
      if (had_offset) {
        latest.current.on_progress(0);
      }
    }

    function handlePointerDown(event: PointerEvent): void {
      // 只认主指针（忽略多指缩放等）。
      if (!event.isPrimary) {
        return;
      }
      // 最左缘让给系统返回手势。
      if (event.clientX <= SYSTEM_EDGE_GUARD_PX) {
        return;
      }
      // 输入框、可选文本区域里不能起手：那些地方横滑是在拖选文本。
      const target = event.target;
      if (target instanceof Element && target.closest(EXCLUDED_SELECTOR)) {
        return;
      }
      // 有浮层开着时不接管横滑：用户在操作弹窗/菜单，不是想拉抽屉。
      const is_open = latest.current.is_open;
      if (!is_open && document.querySelector(OVERLAY_SELECTOR)) {
        return;
      }
      direction = is_open ? "close" : "open";
      tracking = true;
      decided = false;
      start_x = event.clientX;
      start_y = event.clientY;
      start_time = performance.now();
      last_offset = 0;
    }

    function handlePointerMove(event: PointerEvent): void {
      if (!tracking) {
        return;
      }
      if (!event.isPrimary) {
        abort();
        return;
      }
      const dx = event.clientX - start_x;
      const dy = event.clientY - start_y;

      if (!decided) {
        // 纵向明显占优：用户在滚页面，立即放手，别等横向阈值。
        if (Math.abs(dy) > HORIZONTAL_SLOP && Math.abs(dy) > Math.abs(dx) * VERTICAL_DOMINANCE) {
          abort();
          return;
        }
        const is_horizontal =
          Math.abs(dx) >= HORIZONTAL_SLOP &&
          Math.abs(dx) > Math.abs(dy) * VERTICAL_DOMINANCE;
        if (!is_horizontal) {
          return;
        }
        // 打开手势必须向右；关闭手势必须向左。方向不对就不接管。
        if (direction === "open" && dx <= 0) {
          return;
        }
        if (direction === "close" && dx >= 0) {
          return;
        }
        decided = true;
      }

      const width = latest.current.drawer_width;
      // offset 一律用「抽屉露出宽度」表达，打开与关闭共用一条映射。
      const offset =
        direction === "open"
          ? Math.max(0, Math.min(dx, width))
          : Math.max(0, Math.min(width + dx, width));
      last_offset = offset;
      latest.current.on_progress(offset);
      // 已经判定为横滑：阻止浏览器的默认横滑（侧滑返回 / 横向滚动）。
      if (event.cancelable) {
        event.preventDefault();
      }
    }

    function handlePointerUp(): void {
      if (!tracking) {
        return;
      }
      const was_decided = decided;
      const offset = last_offset;
      const elapsed = Math.max(performance.now() - start_time, 1);
      // 位移方向不同，速度符号也要跟着翻：统一成「露出宽度的变化速度」。
      const travel = direction === "open" ? offset : latest.current.drawer_width - offset;
      const velocity = travel / elapsed;
      reset();
      if (!was_decided) {
        return;
      }

      const width = latest.current.drawer_width;
      const threshold = Math.min(width * OPEN_THRESHOLD_RATIO, OPEN_THRESHOLD_MAX_PX);

      if (direction === "open") {
        latest.current.on_settle(offset >= threshold || velocity >= FLING_VELOCITY);
        return;
      }
      // 关闭手势：露出宽度已经很小，或向左甩得够快，就关。
      const moved_in = width - offset;
      latest.current.on_settle(!(moved_in >= CLOSE_SLOP || velocity >= FLING_VELOCITY));
    }

    function handlePointerCancel(): void {
      if (!tracking) {
        return;
      }
      // 已经判定为横滑却被取消（系统手势抢占、页面切换、来电）：
      // 按当前位移收尾，而不是无声归零——否则用户明明划开了却什么都没发生。
      if (decided) {
        handlePointerUp();
        return;
      }
      // 还没判定就取消：安静复位，不挂载抽屉。
      abort();
    }

    // pointerdown 用 passive：按下阶段不需要 preventDefault。
    // pointermove 必须 passive: false —— 判定为横滑后要阻止默认行为。
    window.addEventListener("pointerdown", handlePointerDown, { passive: true });
    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);

    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [enabled]);
}
