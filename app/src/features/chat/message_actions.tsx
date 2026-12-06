import { useMemo, useState } from "react";
import {
  Copy,
  Ellipsis,
  Pencil,
  RefreshCw,
  Trash,
} from "lucide-react";
import type { ConversationNode } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown_menu";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { DeleteMessageDialog } from "./delete_message_dialog";
import { EditMessageDialog } from "./edit_message_dialog";
import type { ChatModelSelection } from "./model_selector";

export interface MessageActionsProps {
  node: ConversationNode;
  is_generating: boolean;
  model_selection: ChatModelSelection;
  /** 菜单是否展开；由列表层统一持有，保证同时只有一条消息的菜单打开。 */
  is_menu_open: boolean;
  on_menu_open_change: (open: boolean) => void;
}

/** 消息悬浮操作区：复制、编辑、重新生成与删除。 */
export function MessageActions({
  node,
  is_generating,
  model_selection,
  is_menu_open,
  on_menu_open_change,
}: MessageActionsProps) {
  const nodes = useChatStore((state) => state.nodes);
  const editNode = useChatStore((state) => state.editNode);
  const deleteNode = useChatStore((state) => state.deleteNode);
  const regenerateMessage = useChatStore((state) => state.regenerateMessage);
  const pushToast = useAppStore((state) => state.pushToast);

  const [is_action_pending, setActionPending] = useState(false);
  const [is_edit_open, setEditOpen] = useState(false);
  const [is_delete_open, setDeleteOpen] = useState(false);

  const is_locked = is_generating || node.status === "streaming";
  const descendant_count = useMemo(() => {
    let count = 0;
    const stack = [node.id];
    while (stack.length > 0) {
      const current_id = stack.pop();
      if (!current_id) {
        continue;
      }
      for (const candidate of nodes) {
        if (candidate.parentId === current_id) {
          count += 1;
          stack.push(candidate.id);
        }
      }
    }
    return count;
  }, [nodes, node.id]);

  async function handleCopy(): Promise<void> {
    try {
      await writeClipboardText(node.content);
      pushToast("已复制");
    } catch {
      pushToast("复制失败，请手动选择文本复制", "error");
    }
  }

  async function handleEditConfirm(content: string): Promise<void> {
    setActionPending(true);
    const succeeded = await editNode(node.id, content);
    setActionPending(false);
    if (!succeeded) {
      return;
    }
    setEditOpen(false);
    pushToast("已保存为新支线，可在顶部「分支结构」查看原支线与复制出的内容");
  }

  async function handleDeleteConfirm(): Promise<void> {
    setActionPending(true);
    const succeeded = await deleteNode(node.id);
    setActionPending(false);
    if (!succeeded) {
      return;
    }
    setDeleteOpen(false);
    pushToast("已删除该消息及其后续内容");
  }

  function handleRegenerate(): void {
    void regenerateMessage(node.id, {
      modelConfigId: model_selection.config_id,
      model: model_selection.model,
      reasoningEffort: model_selection.reasoning_effort,
    });
  }

  return (
    <>
      <DropdownMenu open={is_menu_open} onOpenChange={on_menu_open_change}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="消息操作"
            title="消息操作"
            className={cn(
              "inline-flex size-7 touch:min-h-11 touch:min-w-11 shrink-0 items-center justify-center rounded-control text-muted",
              "opacity-0 pointer-events-none transition-opacity hover:bg-canvas hover:text-fg",
              "group-hover:pointer-events-auto group-hover:opacity-100",
              "focus-visible:pointer-events-auto focus-visible:opacity-100",
              // 触控环境没有悬停：操作入口常显。
              "touch:pointer-events-auto touch:opacity-100",
            )}
          >
            <Ellipsis size={15} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align={node.role === "user" ? "end" : "start"}>
          <DropdownMenuItem
            disabled={!node.content.trim()}
            onSelect={() => void handleCopy()}
          >
            <Copy size={14} />
            复制
          </DropdownMenuItem>
          <DropdownMenuItem disabled={is_locked} onSelect={() => setEditOpen(true)}>
            <Pencil size={14} />
            编辑
          </DropdownMenuItem>
          {node.role === "assistant" ? (
            <DropdownMenuItem disabled={is_locked} onSelect={handleRegenerate}>
              <RefreshCw size={14} />
              重新生成
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator className="my-1 h-px bg-line" />
          <DropdownMenuItem
            tone="danger"
            disabled={is_locked}
            onSelect={() => setDeleteOpen(true)}
          >
            <Trash size={14} />
            删除
          </DropdownMenuItem>
          {is_locked ? (
            <DropdownMenuLabel>
              生成中，编辑、重新生成与删除暂不可用
            </DropdownMenuLabel>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      <EditMessageDialog
        node={is_edit_open ? node : null}
        is_saving={is_action_pending}
        on_cancel={() => setEditOpen(false)}
        on_confirm={(content) => void handleEditConfirm(content)}
      />
      <DeleteMessageDialog
        node={is_delete_open ? node : null}
        descendant_count={descendant_count}
        is_deleting={is_action_pending}
        on_cancel={() => setDeleteOpen(false)}
        on_confirm={() => void handleDeleteConfirm()}
      />
    </>
  );
}

/** 复制到剪贴板；非安全上下文下退回隐藏 textarea 方案。 */
async function writeClipboardText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const succeeded = document.execCommand("copy");
  document.body.removeChild(textarea);
  if (!succeeded) {
    throw new Error("复制失败");
  }
}
