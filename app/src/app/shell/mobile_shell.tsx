import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useAppStore } from "@/stores/app_store";
import { SessionSidebar } from "@/app/sidebar/session_sidebar";
import { PageTabBarHost } from "./mobile_tab_bar";
import { usePageChromeStore } from "./page_chrome";
import { PageHeaderHost } from "./page_header";
import { SessionDrawer } from "./session_drawer";
import { useSessionDrawer } from "./use_session_drawer";

/**
 * 抽屉宽度：对齐 DSH Go 的 `min(320 + 安全区左边距, 视口 - 56)`。
 *
 * 固定 320 而不是跟随可调侧栏宽度：手机上「留 56px 聊天可见」是刻意的手感，
 * 太宽会盖死整个屏幕、太窄又不像抽屉。桌面侧栏仍按用户拖出来的宽度走。
 */
const DRAWER_SIDE_WIDTH = 320;
/** 右侧至少留出的遮罩宽度：再窄就没有地方可点着关闭。 */
const DRAWER_MASK_MIN_WIDTH = 56;

function resolveDrawerWidth(): number {
  const safe_left =
    Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--safe-left"),
    ) || 0;
  return Math.min(DRAWER_SIDE_WIDTH + safe_left, window.innerWidth - DRAWER_MASK_MIN_WIDTH);
}

/**
 * 窄屏形态：统一注册标题栏 + 主内容区 + 可注册底栏。
 *
 * 标题栏与底栏均由当前页面通过 `usePageChrome` 注册，壳层统一挂载宿主。
 */
export function MobileShell({ page }: { page: ReactNode }) {
  const location = useLocation();
  const is_keyboard_open = useAppStore((state) => state.is_keyboard_open);
  const closeSessionDrawer = useAppStore((state) => state.closeSessionDrawer);
  const has_header = usePageChromeStore((state) => Boolean(state.header));
  const is_tab_bar_registered = usePageChromeStore((state) => state.tab_bar.visible);
  const drawer_width = resolveDrawerWidth();
  const drawer = useSessionDrawer(drawer_width);
  const is_chat = location.pathname.startsWith("/chat");
  const show_tab_bar = is_tab_bar_registered && !is_keyboard_open;
  // 稳定引用：memo 过的会话列表靠它判断 props 有没有变，
  // 每次渲染都新建一个箭头函数会让 memo 完全失效。
  const drawer_content = useMemo(
    () => (
      <SessionSidebar on_navigate={closeSessionDrawer} />
    ),
    [closeSessionDrawer],
  );

  // 把「立即开合」注册进 store：顶栏按钮与遮罩点击直接调它，
  // 不必等 React 走完一次渲染再启动动画（那条链路要 70ms 才起步）。
  const setSessionDrawerActions = useAppStore((state) => state.setSessionDrawerActions);
  useEffect(() => {
    setSessionDrawerActions({ open: drawer.open, close: drawer.close });
    return () => setSessionDrawerActions(null);
  }, [setSessionDrawerActions, drawer.open, drawer.close]);

  // 换页即收起抽屉：抽屉里的导航点完就该让出内容。
  // 跳过首次挂载——那时抽屉本来就是关的，无条件 close 会白跑一次动画。
  const previous_path_ref = useRef(location.pathname);
  useEffect(() => {
    if (previous_path_ref.current === location.pathname) {
      return;
    }
    previous_path_ref.current = location.pathname;
    drawer.close();
  }, [location.pathname]);

  return (
    <div
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden"
      style={
        {
          "--page-header-offset": has_header ? "var(--page-header-height)" : "0px",
          "--mobile-tab-bar-offset": show_tab_bar
            ? "var(--mobile-tab-bar-clearance)"
            : "0px",
        } as React.CSSProperties
      }
    >
      {/* 内容区：抽屉拉开时整体右移一点（对齐 DSH Go 的 _SideParallax，14%）。
          只做 translate，不做 scale——缩放会让下层内容重新栅格化，反而更卡。 */}
      <div
        ref={drawer.content_ref}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden will-change-transform"
      >
        <PageHeaderHost />
        {page}
      </div>

      {/* 由页面注册控制显隐；键盘弹出时自动让位给输入区。 */}
      {show_tab_bar ? <PageTabBarHost /> : null}

      <SessionDrawer controller={drawer} width={drawer_width} gesture_enabled={is_chat}>
        {drawer_content}
      </SessionDrawer>
    </div>
  );
}
