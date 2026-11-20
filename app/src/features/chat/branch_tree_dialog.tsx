import { useMemo, useState } from "react";
import type { ConversationNode } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { buildActivePath } from "@/shared/lib/branch";
import { Button } from "@/shared/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader } from "@/shared/ui/dialog";
import { useChatStore } from "@/stores/chat_store";

export interface BranchTreeDialogProps {
  on_close: () => void;
}

interface FlatNodeRow {
  node: ConversationNode;
  depth: number;
}

const ROLE_LABEL: Record<ConversationNode["role"], string> = {
  user: "你",
  assistant: "AI",
  tool: "工具",
  system: "系统",
};

/** 分支结构：整棵节点树缩进展示，点击任意节点切换活跃节点。 */
export function BranchTreeDialog({ on_close }: BranchTreeDialogProps) {
  const nodes = useChatStore((state) => state.nodes);
  const active_node_id = useChatStore((state) => state.active_node_id);
  const activateNode = useChatStore((state) => state.activateNode);
  const is_generating = useChatStore((state) => state.is_generating);
  const [is_switching, setSwitching] = useState(false);

  const rows = useMemo(() => flattenTree(nodes), [nodes]);
  const active_path_ids = useMemo(
    () => new Set(buildActivePath(nodes, active_node_id).map((node) => node.id)),
    [nodes, active_node_id],
  );

  async function handleActivate(node_id: string): Promise<void> {
    if (is_generating || is_switching || node_id === active_node_id) {
      return;
    }
    setSwitching(true);
    await activateNode(node_id);
    setSwitching(false);
  }

  return (
    <Dialog
      open
      onOpenChange={(next_open) => {
        if (!next_open) {
          on_close();
        }
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader
          title="分支结构"
          description="点击任意消息可切换到该支线的最新位置；当前活跃路径以强调色标出。编辑后的复制子树也在这里，可回看旧支线。"
        />
        {is_generating ? (
          <p className="mb-2 rounded-control bg-hover px-2 py-1 text-[12px] text-muted">
            生成过程中暂不可切换分支，请等待回复结束。
          </p>
        ) : null}
        <div className="max-h-[60vh] overflow-y-auto rounded-card border border-line bg-canvas/40 p-1.5">
          {rows.length === 0 ? (
            <p className="px-2 py-6 text-center text-[12.5px] text-muted">
              当前会话还没有消息
            </p>
          ) : (
            rows.map((row) => {
              const is_in_active_path = active_path_ids.has(row.node.id);
              const is_current = row.node.id === active_node_id;
              const preview = row.node.content.replace(/\s+/g, " ").trim();
              return (
                <button
                  key={row.node.id}
                  type="button"
                  aria-current={is_in_active_path ? "true" : undefined}
                  disabled={is_generating || is_switching}
                  title={
                    is_generating ? "生成过程中暂不可切换分支" : "切换到此分支"
                  }
                  onClick={() => void handleActivate(row.node.id)}
                  style={{ paddingLeft: 8 + row.depth * 14 }}
                  className={cn(
                    "flex w-full items-start gap-1.5 rounded-control py-1.5 pr-2 text-left text-[11.5px]",
                    "hover:bg-bg disabled:cursor-not-allowed disabled:opacity-60",
                    is_in_active_path && "bg-bg shadow-[0_1px_1px_rgba(16,24,40,.04)]",
                  )}
                >
                  <span
                    className={cn(
                      "mt-1.5 size-1.5 shrink-0 rounded-full",
                      is_in_active_path ? "bg-accent" : "bg-line-strong",
                    )}
                  />
                  <span className="mt-px shrink-0 text-[11px] text-muted">
                    {ROLE_LABEL[row.node.role]}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate",
                      is_in_active_path ? "text-fg" : "text-muted",
                    )}
                  >
                    {preview || "（空消息）"}
                  </span>
                  {is_current ? (
                    <span className="shrink-0 text-[10.5px] text-accent">当前</span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={on_close}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 按父子关系展开整棵树，同级按 seq / createdAt 升序。 */
function flattenTree(nodes: ConversationNode[]): FlatNodeRow[] {
  const known_ids = new Set(nodes.map((node) => node.id));
  const children_by_parent = new Map<string | null, ConversationNode[]>();

  for (const node of nodes) {
    const parent_key =
      node.parentId && known_ids.has(node.parentId) ? node.parentId : null;
    const siblings = children_by_parent.get(parent_key) ?? [];
    siblings.push(node);
    children_by_parent.set(parent_key, siblings);
  }
  for (const siblings of children_by_parent.values()) {
    siblings.sort(
      (left, right) => left.seq - right.seq || left.createdAt - right.createdAt,
    );
  }

  const rows: FlatNodeRow[] = [];
  const walk = (parent_id: string | null, depth: number): void => {
    for (const node of children_by_parent.get(parent_id) ?? []) {
      rows.push({ node, depth });
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}
