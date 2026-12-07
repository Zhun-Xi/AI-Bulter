import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { TooltipProvider } from "@/shared/ui/tooltip";
import { ToastViewport } from "@/shared/ui/toast";
import { AppShell } from "@/app/app_shell";
import { MotionProvider } from "@/app/motion_provider";
import { ChatPage } from "@/features/chat/chat_page";
import { SettingsLayout } from "@/features/settings/settings_layout";
import { ModelConfigPage } from "@/features/settings/model_config_page";
import { PersonaPage } from "@/features/settings/persona_page";
import { McpPage } from "@/features/settings/mcp_page";
import { SyncPage } from "@/features/settings/sync_page";
import { AboutPage } from "@/features/settings/about_page";
import { MemoryPage } from "@/features/memory/memory_page";
import { SchedulePage } from "@/features/schedule/schedule_page";

export function AppRouter() {
  return (
    <HashRouter>
      {/* 动效运行时：只用 m.* 组件，特性包按需异步加载。 */}
      <MotionProvider>
        <TooltipProvider>
          <Routes>
            <Route path="/" element={<Navigate to="/chat" replace />} />
            <Route element={<AppShell />}>
              <Route path="/chat" element={<ChatPage />} />
              <Route path="/chat/:conversationId" element={<ChatPage />} />
              <Route path="/settings" element={<SettingsLayout />}>
                <Route index element={<Navigate to="/settings/model" replace />} />
                <Route path="model" element={<ModelConfigPage />} />
                <Route path="persona" element={<PersonaPage />} />
                <Route path="mcp" element={<McpPage />} />
                <Route path="sync" element={<SyncPage />} />
                <Route path="about" element={<AboutPage />} />
              </Route>
              <Route path="/memory" element={<MemoryPage />} />
              <Route path="/schedule" element={<SchedulePage />} />
            </Route>
            <Route path="*" element={<Navigate to="/chat" replace />} />
          </Routes>
          <ToastViewport />
        </TooltipProvider>
      </MotionProvider>
    </HashRouter>
  );
}
