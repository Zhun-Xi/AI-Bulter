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

interface AppState {
  app_meta: AppMeta | null;
  is_sidebar_collapsed: boolean;
  is_medium_overlay_open: boolean;
  is_mobile_drawer_open: boolean;
  toasts: ToastItem[];
  loadAppMeta: () => Promise<void>;
  toggleSidebarCollapsed: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  openMediumOverlay: () => void;
  closeMediumOverlay: () => void;
  openMobileDrawer: () => void;
  closeMobileDrawer: () => void;
  pushToast: (message: string, tone?: ToastTone) => void;
  dismissToast: (toast_id: string) => void;
}

export const useAppStore = create<AppState>()((set, get) => ({
  app_meta: null,
  is_sidebar_collapsed: false,
  is_medium_overlay_open: false,
  is_mobile_drawer_open: false,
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

export function readErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}
