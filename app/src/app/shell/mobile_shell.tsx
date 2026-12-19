import { useEffect } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useAppStore } from "@/stores/app_store";
import { SessionSidebar } from "@/app/sidebar/session_sidebar";
import { MobileTabBar } from "./mobile_tab_bar";
import { SessionDrawer } from "./session_drawer";
import { useSessionDrawer } from "./use_session_drawer";

/** 抽屉右侧至少留出的遮罩宽度：再窄就没有地方可点着关闭。 */
const DRAWER_MASK_MIN_WIDTH = 56;
/** 抽屉的最小宽度：再窄连会话标题都放不下。 */
const DRAWER_MIN_WIDTH = 160;

function resolveDrawerWidth(sidebar_width: number): number {
  return Math.max(
    DRAWER_MIN_WIDTH,
    Math.min(sidebar_width, window.innerWidth - DRAWER_MASK_MIN_WIDTH),
  );
}

/**
 * 窄屏形态：顶栏 + 内容区 + 底栏。
 *
 * 顶栏由各页面自己渲染（聊天页要放会话历史钮与会话标题，记忆/日程页只放标题）。
 * 设置页整页推入、隐藏底栏——它不是底栏的三个页签之一。
 */
export function MobileShell() {
  const location = useLocation();
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const is_keyboard_open = useAppStore((state) => state.is_keyboard_open);
  const closeSessionDrawer = useAppStore((state) => state.closeSessionDrawer);
  const drawer_width = resolveDrawerWidth(sidebar_width);
  const drawer = useSessionDrawer(drawer_width);
  const is_chat = location.pathname.startsWith("/chat");
  const is_settings = location.pathname.startsWith("/settings");

  // 换页即收起抽屉：抽屉里的导航点完就该让出内容。
  useEffect(() => {
    closeSessionDrawer();
  }, [location.pathname, closeSessionDrawer]);

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col overflow-hidden">
      <div className="flex min-h-0 flex-1 flex-col">
        <Outlet />
      </div>

      {/* 设置页整页推入时不显示底栏；键盘弹出时让位给输入区。 */}
      {is_settings || is_keyboard_open ? null : <MobileTabBar />}

      <SessionDrawer controller={drawer} width={drawer_width} gesture_enabled={is_chat}>
        <SessionSidebar on_navigate={closeSessionDrawer} show_destinations={false} />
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
