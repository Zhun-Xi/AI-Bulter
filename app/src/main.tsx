import React from "react";
import ReactDOM from "react-dom/client";
import "katex/dist/katex.min.css";
import App from "./App";
import { initializeColdStartChatTarget } from "./features/home/chat_target_store";
import "./styles.css";

// 冷启动强制新建会话：必须在任何组件挂载之前同步完成。
// 否则子路由（如 ChatPage）的 mount effect 会先发起的旧会话异步加载，在清空后才回填。
initializeColdStartChatTarget();
{
  const raw_hash = window.location.hash.replace(/^#/, "") || "/";
  const pathname_only = raw_hash.split("?")[0];
  if (
    (pathname_only.startsWith("/chat/") || pathname_only === "/chat/history") &&
    pathname_only !== "/chat"
  ) {
    window.history.replaceState(window.history.state, "", "#/chat");
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
