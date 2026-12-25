import { HashRouter } from "react-router-dom";
import { ThemeProvider } from "@/theme/theme_provider";
import { ToastViewport } from "@/ui/primitives/toast";
import { AppShell } from "@/app/shell/app_shell";

export function AppRouter() {
  return (
    <HashRouter useTransitions={false}>
      <ThemeProvider>
        <AppShell />
        <ToastViewport />
      </ThemeProvider>
    </HashRouter>
  );
}
