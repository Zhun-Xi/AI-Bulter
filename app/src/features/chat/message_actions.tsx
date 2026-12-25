import { useState } from "react";
import { Copy, Layers, Pencil, RefreshCw, Trash } from "lucide-react";
import type { ConversationNode } from "@/types/domain";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { Button } from "@/ui/primitives/button";
import { TextArea } from "@/ui/primitives/input";
import { Alert } from "@/ui/primitives/alert";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator } from "@/ui/primitives/menu";
import type { ChatModelSelection } from "./model_selector";

export interface MessageActionsProps {
  node: ConversationNode;
  is_menu_open: boolean;
  on_menu_open_change: (open: boolean) => void;
  /** 右键或长按触发菜单时的视口坐标。 */
  anchor_point: { x: number; y: number } | null;
  is_generating: boolean;
  model_selection: ChatModelSelection;
  /** 仅助手消息注入：打开“查看过程”抽屉。 */
  on_view_process?: () => void;
  /** 历史列表等非当前 chat_store 会话的动作覆盖；不传时走 chat_store。 */
  nodes?: ConversationNode[];
  on_edit?: (node_id: string, content: string) => Promise<boolean>;
  on_delete?: (node_id: string) => Promise<boolean>;
  on_regenerate?: (
    assistant_node_id: string,
    model_selection: ChatModelSelection,
  ) => Promise<void> | void;
}

/** 收集节点可复制的正文（多气泡按空行拼接，旧节点退回 content）。 */
function collectCopyableText(node: ConversationNode): string {
  const text_blocks = (node.blocks ?? [])
    .filter((block): block is Extract<typeof block, { kind: "text" }> => block.kind === "text")
    .map((block) => block.content.trim())
    .filter(Boolean);
  if (text_blocks.length > 0) {
    return text_blocks.join("\n\n");
  }
  return node.content;
}

/** 消息上下文菜单（右键或长按气泡弹出）：查看过程、复制、编辑、重新生成、删除。 */
export function MessageActions({
  node,
  is_menu_open,
  on_menu_open_change,
  anchor_point,
  is_generating,
  model_selection,
  on_view_process,
  nodes: provided_nodes,
  on_edit,
  on_delete,
  on_regenerate,
}: MessageActionsProps) {
  const is_narrow = useIsNarrow();
  const pushToast = useAppStore((state) => state.pushToast);
  const store_nodes = useChatStore((state) => state.nodes);
  const editNode = useChatStore((state) => state.editNode);
  const deleteNode = useChatStore((state) => state.deleteNode);
  const regenerateMessage = useChatStore((state) => state.regenerateMessage);
  const nodes = provided_nodes ?? store_nodes;

  const [is_edit_open, setEditOpen] = useState(false);
  const [is_delete_open, setDeleteOpen] = useState(false);
  const [draft, setDraft] = useState(node.content);
  const [is_saving, setSaving] = useState(false);
  const [is_deleting, setDeleting] = useState(false);

  const is_locked = is_generating || node.status === "streaming";
  const is_assistant = node.role === "assistant";
  const copyable_text = collectCopyableText(node);
  const can_copy = copyable_text.trim().length > 0;

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(copyable_text);
      pushToast("已复制");
      return;
    } catch {
      // 剪贴板 API 不可用时退回旧接口。
    }
    const textarea = document.createElement("textarea");
    textarea.value = copyable_text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const succeeded = document.execCommand("copy");
    textarea.remove();
    pushToast(succeeded ? "已复制" : "复制失败，请手动选择文本复制", succeeded ? "info" : "error");
  }

  async function handleEdit(): Promise<void> {
    const content = draft.trim();
    if (!content || content === node.content || is_saving) {
      setEditOpen(false);
      return;
    }
    setSaving(true);
    const succeeded = on_edit
      ? await on_edit(node.id, content)
      : await editNode(node.id, content);
    setSaving(false);
    if (succeeded) {
      setEditOpen(false);
      pushToast("已保存为新支线，可在顶部「分支结构」查看原支线与复制出的内容");
    }
  }

  async function handleDelete(): Promise<void> {
    if (is_deleting) {
      return;
    }
    setDeleting(true);
    const succeeded = on_delete ? await on_delete(node.id) : await deleteNode(node.id);
    setDeleting(false);
    if (succeeded) {
      setDeleteOpen(false);
      pushToast("已删除该消息及其后续内容");
    }
  }

  const descendant_count = countDescendants(nodes, node.id);

  return (
    <>
      <Menu open={is_menu_open} onOpenChange={on_menu_open_change}>
        <MenuContent anchor_point={anchor_point} align={node.role === "user" ? "end" : "start"}>
          {is_assistant && on_view_process ? (
            <MenuItem onSelect={on_view_process}>
              <Layers size={15} />
              查看过程
            </MenuItem>
          ) : null}
          <MenuItem disabled={!can_copy} onSelect={() => void handleCopy()}>
            <Copy size={15} />
            复制
          </MenuItem>
          <MenuItem
            disabled={is_locked}
            onSelect={() => {
              setDraft(node.content);
              setEditOpen(true);
            }}
          >
            <Pencil size={15} />
            编辑
          </MenuItem>
          {is_assistant ? (
            <MenuItem
              disabled={is_locked}
              onSelect={() => {
                if (on_regenerate) {
                  void on_regenerate(node.id, model_selection);
                } else {
                  void regenerateMessage(node.id, {
                    modelConfigId: model_selection.config_id,
                    model: model_selection.model,
                    reasoningEffort: model_selection.reasoning_effort,
                  });
                }
              }}
            >
              <RefreshCw size={15} />
              重新生成
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem tone="danger" disabled={is_locked} onSelect={() => setDeleteOpen(true)}>
            <Trash size={15} />
            删除
          </MenuItem>
          {is_locked ? <MenuLabel>生成中，编辑、重新生成与删除暂不可用</MenuLabel> : null}
        </MenuContent>
      </Menu>

      <Dialog open={is_edit_open} onOpenChange={setEditOpen}>
        <DialogContent size="md">
          <DialogHeader
            title="编辑消息"
            description="保存后将复制该节点之后的内容形成一条新支线，原支线完整保留；新支线停在修改后的这条消息上。"
          />
          <DialogBody>
            <TextArea
              value={draft}
              rows={6}
              autoFocus={!is_narrow}
              placeholder="输入消息内容"
              onChange={(event) => setDraft(event.target.value)}
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!draft.trim() || draft.trim() === node.content || is_saving}
              title={!draft.trim() ? "消息内容不能为空" : undefined}
              onClick={() => void handleEdit()}
            >
              {is_saving ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Alert
        open={is_delete_open}
        onOpenChange={setDeleteOpen}
        title="删除消息"
        description={
          descendant_count > 0
            ? `该消息及其之后 ${descendant_count} 条消息将被删除，无法恢复。若当前活跃消息在其中，将自动回退到父节点。`
            : "该消息将被删除，无法恢复。若它是当前活跃消息，将回退到父节点。"
        }
        actions={[
          {
            label: "取消",
            variant: "cancel",
            disabled: is_deleting,
            onClick: () => setDeleteOpen(false),
          },
          {
            label: is_deleting ? "删除中…" : "删除",
            variant: "destructive",
            disabled: is_deleting,
            onClick: () => void handleDelete(),
          },
        ]}
      />
    </>
  );
}

/** 统计某节点之后（含它自己）的消息条数，用于删除确认文案。 */
function countDescendants(nodes: ConversationNode[], node_id: string): number {
  const subtree_ids = new Set<string>([node_id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) {
      if (node.parentId && subtree_ids.has(node.parentId) && !subtree_ids.has(node.id)) {
        subtree_ids.add(node.id);
        changed = true;
      }
    }
  }
  return subtree_ids.size - 1;
}
