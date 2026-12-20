import { useEffect, useMemo, useRef } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useAppStore } from "@/stores/app_store";
import { SessionSidebar } from "@/app/sidebar/session_sidebar";
import { MobileTabBar } from "./mobile_tab_bar";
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
 * 窄屏形态：顶栏 + 内容区 + 底栏。
 *
 * 顶栏由各页面自己渲染（聊天页要放会话历史钮与会话标题，记忆/日程页只放标题）。
 * 设置页整页推入、隐藏底栏——它不是底栏的三个页签之一。
 */
export function MobileShell() {
  const location = useLocation();
  const is_keyboard_open = useAppStore((state) => state.is_keyboard_open);
  const closeSessionDrawer = useAppStore((state) => state.closeSessionDrawer);
  const drawer_width = resolveDrawerWidth();
  const drawer = useSessionDrawer(drawer_width);
  const is_chat = location.pathname.startsWith("/chat");
  const is_settings = location.pathname.startsWith("/settings");
  // 稳定引用：memo 过的会话列表靠它判断 props 有没有变，
  // 每次渲染都新建一个箭头函数会让 memo 完全失效。
  const drawer_content = useMemo(
    () => (
      <SessionSidebar on_navigate={closeSessionDrawer} show_destinations={false} />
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
    <div className="relative flex h-full min-h-0 w-full flex-col overflow-hidden">
      {/* 内容区：抽屉拉开时整体右移一点（对齐 DSH Go 的 _SideParallax，14%）。
          只做 translate，不做 scale——缩放会让下层内容重新栅格化，反而更卡。 */}
      <div ref={drawer.content_ref} className="flex min-h-0 flex-1 flex-col will-change-transform">
        <Outlet />
      </div>

      {/* 设置页整页推入时不显示底栏；键盘弹出时让位给输入区。 */}
      {is_settings || is_keyboard_open ? null : <MobileTabBar />}

      <SessionDrawer controller={drawer} width={drawer_width} gesture_enabled={is_chat}>
        {drawer_content}
      </SessionDrawer>
    </div>
  );
}

/**
 * 窄屏顶栏：左侧圆形按钮、中间标题、右侧操作。
 *
 * 两侧各占固定宽度，标题永远居中，不会因为左右操作多少而偏移。
 */
export function MobileTopBar({
  left,
  title,
  right,
}: {
  left?: React.ReactNode;
  title: React.ReactNode;
  right?: React.ReactNode;
}) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 px-3">
      <div className="flex w-11 shrink-0 items-center justify-start">{left}</div>
      <div className="min-w-0 flex-1 text-center">{title}</div>
      <div className="flex w-11 shrink-0 items-center justify-end">{right}</div>
    </header>
  );
}
