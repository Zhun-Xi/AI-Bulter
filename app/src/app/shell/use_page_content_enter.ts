import { useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { DURATION_SMOOTH, EASE_OUT } from "@/ui/motion/curves";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

/**
 * 页面「主内容区」的标记属性。
 *
 * 页面把滚动内容挂上这个属性；标题区与底部输入区**不挂**，
 * 换页时它们直接换掉、不参与动画——用户要的是「整页淡入上移」变成
 * 「只有中间那块内容换场」。
 */
export const PAGE_CONTENT_ATTRIBUTE = "data-page-content";

/** 入场位移：8px 足够让人看出方向，又不至于在长列表上显得晃。 */
const ENTER_OFFSET_PX = 8;

/**
 * 换页时只给主内容区播一次入场。
 *
 * 为什么不用 View Transition：它截的是 `root` 整页快照，标题区、底栏、
 * 输入条全都被卷进同一张快照里，想只动中间那块就得给每个区域起名字，
 * 而同一时刻出现两个同名节点会让浏览器丢弃整次过渡。直接对目标元素播
 * WAAPI 更可控，也不受「一次过渡只能有一份快照」的限制。
 *
 * 用 `useLayoutEffect`：动画必须在首帧绘制前挂上，否则会先看到内容完整出现、
 * 再突然退回透明重新淡入，那一下反而像卡了。
 */
export interface PageContentEnterOptions {
  /** 返回 true 时跳过本次主内容入场（例如桌面端设置浮层切换子页时，不应让背景会话跟着闪动）。 */
  should_skip?: (from_path: string, to_path: string) => boolean;
}

export function usePageContentEnter(options?: PageContentEnterOptions): void {
  const { pathname } = useLocation();
  /** 上一次真正播过动画的路径；null 表示还没进入过任何页面。 */
  const previous_path_ref = useRef<string | null>(null);
  const should_skip_ref = useRef(options?.should_skip);
  should_skip_ref.current = options?.should_skip;

  useLayoutEffect(() => {
    const previous_path = previous_path_ref.current;
    previous_path_ref.current = pathname;
    // 冷启动不播：首帧没有可对比的「上一页」，淡入只会像闪了一下。
    // 也顺带跳过 StrictMode 的重复执行（同一路径不会连播两次）。
    if (previous_path === null || previous_path === pathname) {
      return;
    }
    if (should_skip_ref.current?.(previous_path, pathname)) {
      return;
    }
    // 主动服务首页 ↔ 全部历史由 ProactiveChatShell 做主内容层滑动过渡，
    // 这里跳过以免与层动效叠加成双重动画。
    const is_home = (path: string) => path === "/chat" || path === "/chat/history";
    if (is_home(previous_path) && is_home(pathname)) {
      return;
    }
    if (prefersReducedMotion()) {
      return;
    }
    const content = document.querySelector<HTMLElement>(`[${PAGE_CONTENT_ATTRIBUTE}]`);
    if (!content) {
      return;
    }
    content.animate(
      [
        { opacity: 0, transform: `translate3d(0, ${ENTER_OFFSET_PX}px, 0)` },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      // 不写 `fill`：动画结束即交还样式，不会在元素上留下常驻 transform
      // （那会让内部 fixed 浮层改以它为包含块）。
      { duration: DURATION_SMOOTH, easing: EASE_OUT },
    );
  }, [pathname]);
}
