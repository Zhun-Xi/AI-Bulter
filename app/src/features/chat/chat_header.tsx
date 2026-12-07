import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowUpRight, GitBranch, Menu } from "lucide-react";
import type { ConversationSummary } from "@/types/domain";
import { Button } from "@/shared/ui/button";
import { IconButton } from "@/shared/ui/icon_button";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { Tooltip } from "@/shared/ui/tooltip";
import { useAppStore } from "@/stores/app_store";
import { useSessionStore } from "@/stores/session_store";

export interface ChatHeaderProps {
  conversation: ConversationSummary | null;
  is_loading: boolean;
  /** 由节点 status === "streaming" 派生，刷新后仍然可信。 */
  has_streaming_node: boolean;
  on_open_branch_tree: () => void;
  is_branch_tree_available: boolean;
}

/** 对话页头部：标题、临时标记、分支结构与转为正式。 */
export function ChatHeader({
  conversation,
  is_loading,
  has_streaming_node,
  on_open_branch_tree,
  is_branch_tree_available,
}: ChatHeaderProps) {
  const openSidebarOverlay = useAppStore((state) => state.openSidebarOverlay);
  const is_narrow = useIsNarrow();
  const convertTemp = useSessionStore((state) => state.convertTemp);
  const navigate = useNavigate();
  const [is_converting, setConverting] = useState(false);

  async function handleConvertTemp(): Promise<void> {
    if (!conversation || !conversation.isTemp || is_converting || has_streaming_node) {
      return;
    }
    setConverting(true);
    const new_id = await convertTemp(conversation.id);
    setConverting(false);
    if (new_id) {
      navigate(`/chat/${new_id}`);
    }
  }

  const title = conversation?.title ?? (is_loading ? "加载中…" : "对话");

  return (
    <header className="flex h-[52px] shrink-0 items-center gap-1.5 border-b border-line/70 px-3 md:px-6">
      <IconButton label="打开侧边栏" onClick={openSidebarOverlay} className="md:hidden">
        <Menu size={18} />
      </IconButton>

      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h1
          className="truncate text-[13.5px] font-medium tracking-[-0.01em] text-fg"
          // 与侧栏当前会话标题共用同一个 view-transition-name。
          // 窄屏抽屉里也会带名字，那时页头不参与（避免两个同名节点被浏览器丢弃）；
          // 宽/中屏侧栏与页头同屏，名字只在这里。
          data-view-transition-title={conversation && !is_narrow ? "" : undefined}
        >
          {title}
        </h1>
        {conversation?.isTemp ? (
          <span className="shrink-0 rounded-full border border-line bg-canvas px-1.5 text-[10px] leading-4 text-muted">
            临时
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Tooltip
          content={is_branch_tree_available ? "查看分支结构" : "会话加载后可查看分支结构"}
        >
          <IconButton
            label="分支结构"
            title={
              is_branch_tree_available ? "查看分支结构" : "会话加载后可查看分支结构"
            }
            disabled={!is_branch_tree_available}
            onClick={on_open_branch_tree}
          >
            <GitBranch size={16} />
          </IconButton>
        </Tooltip>

        {conversation?.isTemp ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={is_converting || has_streaming_node}
            title={has_streaming_node ? "生成结束后才能转为正式会话" : undefined}
            onClick={() => void handleConvertTemp()}
          >
            <ArrowUpRight size={14} />
            {is_converting ? "转换中…" : "转为正式"}
          </Button>
        ) : null}
      </div>
    </header>
  );
}
