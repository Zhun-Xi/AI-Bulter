import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { ThemeProvider } from "@/theme/theme_provider";
import { ToastViewport } from "@/ui/primitives/toast";
import { AppShell } from "@/app/shell/app_shell";
import { ChatPage } from "@/features/chat/chat_page";
import { ProactiveChatShell } from "@/features/home/proactive_chat_shell";
import { ProactiveHomeView } from "@/features/home/proactive_home_view";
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

export function AppRouter() {
  return (
    <HashRouter>
      <ThemeProvider>
        <Routes>
          <Route path="/" element={<Navigate to="/chat" replace />} />
          <Route element={<AppShell />}>
            {/* /chat 永远是主动服务主页；/chat/history 为负一层；/chat/:conversationId 为普通会话页。 */}
            <Route path="/chat" element={<ProactiveChatShell />}>
              <Route index element={<ProactiveHomeView />} />
              <Route path="history" element={<HistoryPage />} />
            </Route>
            <Route path="/chat/:conversationId" element={<ChatPage />} />
            <Route path="/memory" element={<MemoryPage />} />
            <Route path="/schedule" element={<SchedulePage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/settings/model" element={<ModelConfigPage />} />
            <Route path="/settings/model/providers" element={<ModelProvidersPage />} />
            <Route path="/settings/model/providers/:configId" element={<ProviderEditorPage />} />
            <Route
              path="/settings/model/add"
              element={<ProviderEditorPage title="新增来源" mode="create" />}
            />
            <Route path="/settings/plugins" element={<PluginPage />} />
            <Route path="/settings/mcp" element={<Navigate to="/settings/plugins" replace />} />
            <Route path="/settings/appearance" element={<AppearancePage />} />
            <Route path="/settings/persona" element={<PersonaPage />} />
            <Route path="/settings/sync" element={<SyncPage />} />
            <Route path="/settings/about" element={<AboutPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/chat" replace />} />
        </Routes>
        <ToastViewport />
      </ThemeProvider>
    </HashRouter>
  );
}
