import { useLayoutEffect, useRef, type ReactNode } from "react";
import { create } from "zustand";
import type { NavEntry } from "./nav_entries";

export type PageHeaderTitleAlign = "left" | "center";
export type PageHeaderActionVariant = "circle" | "icon" | "primary" | "secondary" | "ghost";

/**
 * 标题栏左右按钮注册项。
 *
 * 页面既可以通过声明式字段（icon / label / variant / onClick）注册统一风格按钮，
 * 也可以通过 `render` 传入自定义交互节点。
 */
export interface PageHeaderAction {
  id: string;
  label: string;
  icon?: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  /** 不传时窄屏默认 `circle`，桌面端默认 `icon`（若 `showLabel` 为 true 则为 `secondary`）。 */
  variant?: PageHeaderActionVariant;
  /** 是否显示文字；`circle` / `icon` 默认仅显示图标，其余变体默认显示文字。 */
  showLabel?: boolean;
  /** 自定义节点；传入后优先直接渲染该节点。 */
  render?: ReactNode;
}

/** 页面标题区注册配置。 */
export interface PageHeaderConfig {
  /** 页面标题文本，或自定义标题节点（例如聊天页可点击重命名的标题按钮）。 */
  title: ReactNode;
  /** 标题下方副标题（可选）。 */
  subtitle?: ReactNode;
  /** 标题旁的状态徽章（例如「临时」标签，可选）。 */
  badge?: ReactNode;
  /** 标题位置：居左或居中；不传时窄屏默认居中、桌面端默认居左。 */
  titleAlign?: PageHeaderTitleAlign;
  /** 左侧按钮注册区。 */
  leftActions?: PageHeaderAction[];
  /** 右侧按钮注册区。 */
  rightActions?: PageHeaderAction[];
  /** 是否启用渐进模糊背景（默认开启）。 */
  gradualBlur?: boolean;
}

/** 页面底栏注册配置（基于程序内已实现的液态玻璃 TabBar 组件）。 */
export interface PageTabBarConfig {
  /** 是否显示底栏（默认 true）。 */
  visible?: boolean;
  /** 自定义主胶囊页签项；不传则使用默认 `TAB_ENTRIES`（聊天 / 记忆 / 日程）。 */
  entries?: NavEntry[];
  /** 自定义右侧独立圆钮；不传则使用默认 `SETTINGS_ENTRY`（设置），传 `null` 隐藏右侧圆钮。 */
  trailingEntry?: NavEntry | null;
  /** 是否在底栏与主内容区之间显示对比度增强渐变（默认 true；页面自带底部渐变时可关闭避免叠加）。 */
  scrim?: boolean;
  /** 是否在桌面端也显示底栏（默认 false，桌面端由左侧常驻侧栏承担导航）。 */
  showOnDesktop?: boolean;
  /**
   * 页签切换是否替换当前历史条目（默认 false，即压入新条目）。
   *
   * 用于「同一区域的多个页签」：它们共享一个历史位置，返回键不会在页签之间
   * 来回跳转，而是直接退回所属的上一层页面。
   */
  replaceHistory?: boolean;
}

export interface PageChromeConfig {
  /** 注册页面标题区；传 `null` 表示本页不显示标题区。 */
  header?: PageHeaderConfig | null;
  /**
   * 注册底栏：
   * - `true`：使用默认主导航底栏（窄屏显示、键盘弹出时自动隐藏）；
   * - `false` / `undefined`：不显示底栏；
   * - `PageTabBarConfig`：自定义底栏行为与页签项。
   */
  tabBar?: boolean | PageTabBarConfig;
}

export interface ResolvedPageTabBarConfig {
  visible: boolean;
  entries?: NavEntry[];
  trailingEntry?: NavEntry | null;
  scrim: boolean;
  showOnDesktop: boolean;
  replaceHistory: boolean;
}

export function resolvePageTabBarConfig(
  tab_bar: boolean | PageTabBarConfig | undefined,
): ResolvedPageTabBarConfig {
  if (!tab_bar) {
    return {
      visible: false,
      scrim: false,
      showOnDesktop: false,
      replaceHistory: false,
    };
  }
  if (tab_bar === true) {
    return {
      visible: true,
      scrim: true,
      showOnDesktop: false,
      replaceHistory: false,
    };
  }
  return {
    visible: tab_bar.visible ?? true,
    entries: tab_bar.entries,
    trailingEntry: tab_bar.trailingEntry,
    scrim: tab_bar.scrim ?? true,
    showOnDesktop: tab_bar.showOnDesktop ?? false,
    replaceHistory: tab_bar.replaceHistory ?? false,
  };
}

interface PageChromeState {
  owner_id: symbol | null;
  header: PageHeaderConfig | null;
  tab_bar: ResolvedPageTabBarConfig;
  register: (owner_id: symbol, config: PageChromeConfig) => void;
  unregister: (owner_id: symbol) => void;
}

const HIDDEN_TAB_BAR: ResolvedPageTabBarConfig = {
  visible: false,
  scrim: false,
  showOnDesktop: false,
  replaceHistory: false,
};

/**
 * 全局页面外壳注册表（标题区 + 可注册底栏）。
 *
 * 标题区与底栏宿主作为 `<Outlet />` 的兄弟节点挂在壳层，
 * 只订阅本 store，因此页面更新标题或按钮状态时不会触发壳层重绘 `<Outlet />`。
 */
export const usePageChromeStore = create<PageChromeState>((set) => ({
  owner_id: null,
  header: null,
  tab_bar: HIDDEN_TAB_BAR,

  register(owner_id, config) {
    set({
      owner_id,
      header: config.header ?? null,
      tab_bar: resolvePageTabBarConfig(config.tabBar),
    });
  },

  unregister(owner_id) {
    set((state) => {
      // 切页时新页面可能已先完成注册，只有仍是当前持有者时才清空。
      if (state.owner_id !== owner_id) {
        return state;
      }
      return {
        owner_id: null,
        header: null,
        tab_bar: HIDDEN_TAB_BAR,
      };
    });
  },
}));

/**
 * 页面级注册入口：向当前壳层注册标题区与可选底栏。
 *
 * 使用 `useLayoutEffect` 同步写入，确保首帧绘制前标题区与底栏已就位，
 * 避免切页时闪动或出现上一页残留。
 */
export function usePageChrome(config: PageChromeConfig, enabled = true): void {
  const owner_id_ref = useRef<symbol | null>(null);
  if (owner_id_ref.current === null) {
    owner_id_ref.current = Symbol("page-chrome");
  }
  const owner_id = owner_id_ref.current;

  useLayoutEffect(() => {
    if (!enabled) {
      return;
    }
    usePageChromeStore.getState().register(owner_id, config);
  });

  useLayoutEffect(() => {
    if (!enabled) {
      return;
    }
    return () => {
      usePageChromeStore.getState().unregister(owner_id);
    };
  }, [owner_id, enabled]);
}
