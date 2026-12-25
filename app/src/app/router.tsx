import { HashRouter } from "react-router-dom";
import { ThemeProvider } from "@/theme/theme_provider";
import { MessageFlightLayer } from "@/features/chat/message_flight_layer";
import { ToastViewport } from "@/ui/primitives/toast";
import { AppShell } from "@/app/shell/app_shell";

export function AppRouter() {
  return (
    <HashRouter useTransitions={false}>
      <ThemeProvider>
        <AppShell />
        <MessageFlightLayer />
        <ToastViewport />
      </ThemeProvider>
    </HashRouter>
  );
}
