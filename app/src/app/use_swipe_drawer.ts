import { useEffect, useRef } from "react";

/**
 * 起手判定（任意处右滑版）。
 *
 * 手机整屏都能起手，误触代价比「只有左缘」高得多，所以方向锁更严：
 * 横向位移先过 12px，且必须明显大于纵向位移（1.15 倍），才判定为横滑。
 * 阈值不宜过大：用户抱怨「很难拉出来」，大部分是起步那一下被卡掉了。
 */
const HORIZONTAL_SLOP = 12;
const VERTICAL_DOMINANCE = 1.15;
/** 松手吸附：位移取「抽屉宽度 35%」与 88px 的较小值，短抽屉也够得着。 */
const OPEN_THRESHOLD_RATIO = 0.35;
const OPEN_THRESHOLD_MAX_PX = 88;
/** 快速轻扫（px/ms）时忽略位移阈值，直接按方向判定。 */
const FLING_VELOCITY = 0.25;
/**
 * 无排除带时（三键导航 / 系统拒绝排除），最左侧这条窄带留给系统返回手势。
 *
 * 有排除带时不再做这个守卫：排除带本身就是为了把这段区域从系统手势里要回来，
 * 再挡一刀等于白排除——这正是之前「几乎拉不出来」的直接原因。
 */
const SYSTEM_EDGE_GUARD_PX = 24;

/**
 * 系统手势排除带（CSS 像素纵向范围）。
 *
 * Android 手势导航下，只有原生 `setSystemGestureExclusionRects` 排除过的区域
 * 才收得到完整的横向 pointer 事件；其余位置横滑会被 SystemUI pilfer，
 * 前端只能拿到 pointercancel。原生把排除带的上下界写在 `aiBulterSafeArea` 上。
 */
interface SwipeBand {
  /** 上界；< 0 表示没有排除带（三键导航，或系统拒绝排除）。 */
  top: number;
  bottom: number;
}

function readSwipeBand(): SwipeBand | null {
  const bridge = window.aiBulterSafeArea;
  if (!bridge?.getSwipeBand) {
    return null;
  }
  try {
    return JSON.parse(bridge.getSwipeBand()) as SwipeBand;
  } catch {
    return null;
  }
}
/**
 * 左侧抽屉的打开手势（`useSwipeDrawer`）。
 *
 * 只负责「打开」。关闭走点遮罩、返回键与抽屉内导航三条路径：
 * 抽屉打开后向左滑同样会撞上系统返回手势，而系统的排除区受约 200dp 高度上限，
 * 无法覆盖整块面板，所以前端不在这里硬扛。
 */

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
      // 抽屉已打开时不做任何跟手：关闭手势必然与系统返回手势冲突，交给遮罩/返回键。
      if (latest.current.is_open) {
        return;
      }
      // 有排除带时只在这条带内起手：带外横滑会被 SystemUI 抢走，
      // 表现为「拖到一半抽屉消失」，不如干脆不接管。
      const band = readSwipeBand();
      const has_band = band !== null && band.top >= 0;
      if (has_band) {
        if (event.clientY < band.top || event.clientY > band.bottom) {
          return;
        }
      } else if (event.clientX <= SYSTEM_EDGE_GUARD_PX) {
        // 没有排除带（三键导航等）时，最左缘留给系统返回手势。
        return;
      }
      // 输入框、可选文本区域里不能起手：那些地方横滑是在拖选文本。
      const target = event.target;
      if (target instanceof Element && target.closest(EXCLUDED_SELECTOR)) {
        return;
      }
      // 有浮层开着时不接管横滑：用户在操作弹窗/菜单，不是想拉抽屉。
      if (document.querySelector(OVERLAY_SELECTOR)) {
        return;
      }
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
        // 只接管向右的横滑（打开抽屉）；向左留给页面自己的横向手势。
        if (dx <= 0) {
          return;
        }
        decided = true;
      }

      const width = latest.current.drawer_width;
      const offset = Math.max(0, Math.min(dx, width));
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
      const velocity = offset / elapsed;
      reset();
      if (!was_decided) {
        return;
      }

      const width = latest.current.drawer_width;
      const threshold = Math.min(width * OPEN_THRESHOLD_RATIO, OPEN_THRESHOLD_MAX_PX);
      latest.current.on_settle(offset >= threshold || velocity >= FLING_VELOCITY);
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
