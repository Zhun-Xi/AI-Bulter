import { create } from "zustand";
import { getAppMeta } from "@/api/app_api";
import type { AppMeta } from "@/types/domain";
import { generateId } from "@/shared/lib/id";

export type ToastTone = "info" | "error";

export interface ToastItem {
  id: string;
  message: string;
  tone: ToastTone;
}

const TOAST_DURATION_MS = 3200;
const toast_timers = new Map<string, number>();

/** 侧边栏宽度的持久化键；常驻侧栏与抽屉共用一个值，跨重启保留。 */
const SIDEBAR_WIDTH_STORAGE_KEY = "ai-bulter:sidebar-width";
/** 侧边栏宽度可调范围与默认值；默认 300 保证抽屉比旧版 280 更宽。 */
export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 480;
export const DEFAULT_SIDEBAR_WIDTH = 300;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return DEFAULT_SIDEBAR_WIDTH;
  }
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

/** 读持久化的侧边栏宽度；读不到或非法时回默认值。 */
function readStoredSidebarWidth(): number {
  try {
    const parsed = Number(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
    if (Number.isFinite(parsed) && parsed > 0) {
      return clampSidebarWidth(parsed);
    }
  } catch {
    // 隐私模式等场景读不到 localStorage：用默认宽度即可。
  }
  return DEFAULT_SIDEBAR_WIDTH;
}

interface AppState {
  app_meta: AppMeta | null;
  is_sidebar_collapsed: boolean;
  is_medium_overlay_open: boolean;
  is_mobile_drawer_open: boolean;
  sidebar_width: number;
  /** 软键盘正在弹出（可视视口明显矮于布局视口）；由 useAppViewport 维护。 */
  is_keyboard_open: boolean;
  toasts: ToastItem[];
  loadAppMeta: () => Promise<void>;
  toggleSidebarCollapsed: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  /** 拖拽过程中的实时调宽：只改内存，不落盘。 */
  setSidebarWidth: (width: number) => void;
  /** 拖拽结束时把当前宽度写入 localStorage。 */
  commitSidebarWidth: () => void;
  openMediumOverlay: () => void;
  closeMediumOverlay: () => void;
  openMobileDrawer: () => void;
  closeMobileDrawer: () => void;
  setKeyboardOpen: (is_open: boolean) => void;
  pushToast: (message: string, tone?: ToastTone) => void;
  dismissToast: (toast_id: string) => void;
}

export const useAppStore = create<AppState>()((set, get) => ({
  app_meta: null,
  is_sidebar_collapsed: false,
  is_medium_overlay_open: false,
  is_mobile_drawer_open: false,
  sidebar_width: readStoredSidebarWidth(),
  is_keyboard_open: false,
  toasts: [],
  loadAppMeta: async () => {
    try {
      const app_meta = await getAppMeta();
      set({ app_meta });
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取应用信息失败";
      get().pushToast(message, "error");
    }
  },
  toggleSidebarCollapsed: () => {
    set((state) => ({ is_sidebar_collapsed: !state.is_sidebar_collapsed }));
  },
  setSidebarCollapsed: (collapsed) => {
    set({ is_sidebar_collapsed: collapsed });
  },
  setSidebarWidth: (width) => {
    set({ sidebar_width: clampSidebarWidth(width) });
  },
  commitSidebarWidth: () => {
    const width = get().sidebar_width;
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
    } catch {
      // 写不进就只当本次会话有效。
    }
  },
  openMediumOverlay: () => {
    set({ is_medium_overlay_open: true });
  },
  closeMediumOverlay: () => {
    set({ is_medium_overlay_open: false });
  },
  openMobileDrawer: () => {
    set({ is_mobile_drawer_open: true });
  },
  closeMobileDrawer: () => {
    set({ is_mobile_drawer_open: false });
  },
  setKeyboardOpen: (is_open) => {
    set({ is_keyboard_open: is_open });
  },
  pushToast: (message, tone = "info") => {
    const id = generateId();
    set((state) => ({ toasts: [...state.toasts, { id, message, tone }] }));
    const timer = window.setTimeout(() => {
      toast_timers.delete(id);
      set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
    }, TOAST_DURATION_MS);
    toast_timers.set(id, timer);
  },
  dismissToast: (toast_id) => {
    const timer = toast_timers.get(toast_id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toast_timers.delete(toast_id);
    }
    set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== toast_id) }));
  },
}));

/** AppError 各变体的 Display 前缀，用户不需要看到这些技术措辞。 */
const ERROR_MESSAGE_PREFIXES = [
  "参数错误: ",
  "未找到: ",
  "内部错误: ",
  "数据库操作失败: ",
  "文件读写失败: ",
  "MCP 操作失败: ",
  "模型请求失败: ",
  "文档解析失败: ",
];

export function readErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    // 业务提示本身已经足够清楚（如「已存在相同的记忆内容，请直接编辑那条记忆」），
    // 去掉后端 Display 拼上的技术前缀，避免「参数错误: …」这类口吻。
    let message = error.message;
    for (const prefix of ERROR_MESSAGE_PREFIXES) {
      if (message.startsWith(prefix)) {
        message = message.slice(prefix.length);
        break;
      }
    }
    return message;
  }
  return fallback;
}
