import { AppRouter } from "@/app/router";
import { ErrorBoundary } from "@/ui/primitives/error_boundary";

function App() {
  return (
    <ErrorBoundary>
      <AppRouter />
    </ErrorBoundary>
  );
}

export default App;
