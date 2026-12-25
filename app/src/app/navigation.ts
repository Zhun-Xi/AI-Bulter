import { useCallback } from "react";
import { useLocation, useNavigate, type NavigateFunction } from "react-router-dom";

/**
 * 路由父级：当站内没有可退的历史条目时，返回钮应该落到哪一页。
 *
 * 返回钮一律先退站内历史；只有刷新/深链进入（history.state.idx === 0）时
 * 才沿这条父级链 replace 兜底，保证任何位置都能逐级走回聊天页。
 */
export function resolveParentPath(pathname: string): string {
  if (/^\/settings\/model\/providers\/[^/]+$/.test(pathname)) {
    return "/settings/model/providers";
  }
  if (pathname === "/settings") {
    return "/chat";
  }
  if (pathname.startsWith("/settings/")) {
    return "/settings";
  }
  return "/chat";
}

/**
 * 站内是否存在可退的上一页。
 *
 * react-router 在每条 history 记录的 state 里维护 `idx`：首条为 0，push 递增、
 * replace 不变。不能用 `window.history.length`——它包含刷新前的站点外历史，
 * 也不能只判断 `location.key !== "default"`——刷新后 key 会变化。
 */
export function hasInAppHistory(): boolean {
  const state: unknown = window.history.state;
  if (typeof state !== "object" || state === null) {
    return false;
  }
  const index = (state as { idx?: unknown }).idx;
  return typeof index === "number" && index > 0;
}

/** 统一返回：有站内历史就退栈，否则替换到 fallback。 */
export function navigateBack(navigate: NavigateFunction, fallback: string): void {
  if (hasInAppHistory()) {
    void navigate(-1);
    return;
  }
  void navigate(fallback, { replace: true });
}

/** 页面顶层「返回」按钮的统一入口：按当前路径推导 fallback，再走历史回退。 */
export function useRouteBack(): () => void {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return useCallback(() => {
    navigateBack(navigate, resolveParentPath(pathname));
  }, [navigate, pathname]);
}

