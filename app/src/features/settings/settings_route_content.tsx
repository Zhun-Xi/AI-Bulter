import { memo, useRef, type ReactNode } from "react";
import { useLocation, useRoutes } from "react-router-dom";
import { SETTINGS_ROUTE_OBJECTS } from "@/app/route_config";

/**
 * 设置路由内容：只订阅当前 location，切换设置子页时仅这一层重绘。
 * 退场动画期间 location 已离开设置区，继续保留最后一份内容避免面板变空。
 */
export const SettingsRouteContent = memo(function SettingsRouteContent() {
  const location = useLocation();
  const is_settings =
    location.pathname === "/settings" || location.pathname.startsWith("/settings/");
  const element = useRoutes(SETTINGS_ROUTE_OBJECTS, location);
  const last_element_ref = useRef<ReactNode>(is_settings ? element : null);
  if (is_settings && element) {
    last_element_ref.current = element;
  }
  return <>{is_settings ? element : last_element_ref.current}</>;
});
