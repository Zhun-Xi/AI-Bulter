import { Navigate, type RouteObject } from "react-router-dom";
import { ChatPage } from "@/features/chat/chat_page";
import { ProactiveChatShell } from "@/features/home/proactive_chat_shell";
import { HomeLayerView } from "@/features/home/home_layer_view";
import { HistoryPage } from "@/features/history/history_page";
import { MemoryPage } from "@/features/memory/memory_page";
import { SchedulePage } from "@/features/schedule/schedule_page";
import { SettingsPage } from "@/features/settings/settings_page";
import {
  ModelConfigPage,
  ModelProvidersPage,
} from "@/features/settings/model_config_page";
import { ProviderEditorPage } from "@/features/settings/provider_editor_page";
import { PluginPage } from "@/features/settings/plugin_page";
import { AppearancePage } from "@/features/settings/appearance_page";
import { PersonaPage } from "@/features/settings/persona_page";
import { SyncPage } from "@/features/settings/sync_page";
import { AboutPage } from "@/features/settings/about_page";
import { UpdatePage } from "@/features/settings/update_page";

/**
 * 主页面路由表。
 *
 * 桌面端打开设置时会把这张表按「背景位置」渲染，保证设置面板浮在当前会话之上，
 * 背景会话及其内部状态原样保留；移动端仍按正常路由整页切换。
 */
export const MAIN_ROUTE_OBJECTS: RouteObject[] = [
  { path: "/", element: <Navigate to="/chat" replace /> },
  {
    path: "/chat",
    element: <ProactiveChatShell />,
    children: [
      { index: true, element: <HomeLayerView /> },
      { path: "history", element: <HistoryPage /> },
    ],
  },
  { path: "/chat/:conversationId", element: <ChatPage /> },
  { path: "/memory", element: <MemoryPage /> },
  { path: "/schedule", element: <SchedulePage /> },
  { path: "*", element: <Navigate to="/chat" replace /> },
];

/** 设置页子路由表：移动端整页使用，桌面端装在设置弹层右栏里。 */
export const SETTINGS_ROUTE_OBJECTS: RouteObject[] = [
  { path: "/settings", element: <SettingsPage /> },
  { path: "/settings/model", element: <ModelProvidersPage /> },
  { path: "/settings/model/selection", element: <ModelConfigPage /> },
  {
    path: "/settings/model/providers",
    element: <Navigate to="/settings/model" replace />,
  },
  { path: "/settings/model/providers/:configId", element: <ProviderEditorPage /> },
  {
    path: "/settings/model/add",
    element: <ProviderEditorPage title="新增来源" mode="create" />,
  },
  { path: "/settings/plugins", element: <PluginPage /> },
  { path: "/settings/mcp", element: <Navigate to="/settings/plugins" replace /> },
  { path: "/settings/appearance", element: <AppearancePage /> },
  { path: "/settings/persona", element: <PersonaPage /> },
  { path: "/settings/sync", element: <SyncPage /> },
  { path: "/settings/about", element: <AboutPage /> },
  { path: "/settings/update", element: <UpdatePage /> },
  { path: "/settings/*", element: <Navigate to="/settings" replace /> },
  { path: "*", element: null },
];
