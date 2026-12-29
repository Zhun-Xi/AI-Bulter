import { AppRouter } from "@/app/router";
import { AppUpdateNotifier } from "@/app/update_notifier";
import { ErrorBoundary } from "@/ui/primitives/error_boundary";

function App() {
  return (
    <ErrorBoundary>
      <AppRouter />
      <AppUpdateNotifier />
    </ErrorBoundary>
  );
}

export default App;
