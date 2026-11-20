import { useMemo, useState } from "react";
import {
  Copy,
  Ellipsis,
  GitBranch,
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
import { createDemoToolCall } from "./demo_tool_call";
import { DeleteMessageDialog } from "./delete_message_dialog";
import { EditMessageDialog } from "./edit_message_dialog";

export interface MessageActionsProps {
  node: ConversationNode;
  is_generating: boolean;
  model_config_id: string | null;
  is_demo_tool_enabled: boolean;
}

/** 消息悬浮操作区：复制、编辑、重新生成、分叉与删除。 */
export function MessageActions({
  node,
  is_generating,
  model_config_id,
  is_demo_tool_enabled,
}: MessageActionsProps) {
  const nodes = useChatStore((state) => state.nodes);
  const editNode = useChatStore((state) => state.editNode);
  const deleteNode = useChatStore((state) => state.deleteNode);
  const activateNode = useChatStore((state) => state.activateNode);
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

  async function handleFork(): Promise<void> {
    const succeeded = await activateNode(node.id);
    if (!succeeded) {
      return;
    }
    pushToast("已切换到此节点，发送新消息将形成新支线");
  }

  function handleRegenerate(): void {
    void regenerateMessage(node.id, {
      demoToolCall: is_demo_tool_enabled ? createDemoToolCall() : null,
      modelConfigId: model_config_id,
    });
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="消息操作"
            title="消息操作"
            className={cn(
              "inline-flex size-11 shrink-0 items-center justify-center rounded-control text-muted md:size-7",
              "opacity-0 pointer-events-none transition-opacity hover:bg-canvas hover:text-fg",
              "group-hover:pointer-events-auto group-hover:opacity-100",
              "focus-visible:pointer-events-auto focus-visible:opacity-100",
              "max-md:pointer-events-auto max-md:opacity-100",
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
          <DropdownMenuItem disabled={is_locked} onSelect={() => void handleFork()}>
            <GitBranch size={14} />
            从此处分叉
          </DropdownMenuItem>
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
              生成中，编辑、重新生成、分叉与删除暂不可用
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
