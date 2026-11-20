import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/shared/ui/button";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/** 兜底错误边界：任一子树渲染异常时展示可恢复页面，避免整页白屏。 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("界面渲染异常", error, info.componentStack);
  }

  handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }
    return (
      <div className="flex h-full min-h-screen flex-col items-center justify-center gap-4 bg-canvas px-6 text-center">
        <div className="flex size-12 items-center justify-center rounded-full bg-bg text-danger shadow-card">
          <AlertTriangle size={22} />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-[18px] font-medium text-fg">页面出了点问题</h1>
          <p className="max-w-[420px] text-[13px] leading-relaxed text-muted">
            界面渲染时发生异常，已停止继续渲染以免数据错乱。刷新后通常可以恢复。
          </p>
          <p className="max-w-[420px] break-words text-[11.5px] text-muted/80">
            {this.state.error.message}
          </p>
        </div>
        <Button variant="primary" onClick={this.handleReload}>
          刷新页面
        </Button>
      </div>
    );
  }
}
