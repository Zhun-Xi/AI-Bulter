import { useMemo, useState } from "react";
import type { ConversationNode } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { useChatStore, selectActivePath } from "@/stores/chat_store";
import { Button } from "@/ui/primitives/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";

const ROLE_LABEL: Record<ConversationNode["role"], string> = {
  user: "你",
  assistant: "AI",
  tool: "工具",
  system: "系统",
};

interface TreeRow {
  node: ConversationNode;
  depth: number;
}

/** 把节点树摊平成带缩进深度的行；父节点找不到的孤儿节点按根处理。 */
function flattenTree(nodes: ConversationNode[]): TreeRow[] {
  const node_index = new Map(nodes.map((node) => [node.id, node]));
  const children_of = new Map<string | null, ConversationNode[]>();
  for (const node of nodes) {
    const parent_id = node.parentId && node_index.has(node.parentId) ? node.parentId : null;
    const bucket = children_of.get(parent_id);
    if (bucket) {
      bucket.push(node);
    } else {
      children_of.set(parent_id, [node]);
    }
  }
  for (const bucket of children_of.values()) {
    bucket.sort((left, right) => left.seq - right.seq || left.createdAt - right.createdAt);
  }
  const rows: TreeRow[] = [];
  const visited = new Set<string>();
  const walk = (parent_id: string | null, depth: number): void => {
    for (const node of children_of.get(parent_id) ?? []) {
      if (visited.has(node.id)) {
        continue;
      }
      visited.add(node.id);
      rows.push({ node, depth });
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

/** 分支结构：点击任意消息切换到该支线的最新位置。 */
export function BranchTreeDialog({ on_close }: { on_close: () => void }) {
  const nodes = useChatStore((state) => state.nodes);
  const active_node_id = useChatStore((state) => state.active_node_id);
  const is_generating = useChatStore((state) => state.is_generating);
  const activateNode = useChatStore((state) => state.activateNode);
  const [is_switching, setSwitching] = useState(false);

  const rows = useMemo(() => flattenTree(nodes), [nodes]);
  const active_path_ids = useMemo(
    () => new Set(selectActivePath({ nodes, active_node_id }).map((node) => node.id)),
    [nodes, active_node_id],
  );

  async function handleSelect(node: ConversationNode): Promise<void> {
    if (is_generating || is_switching) {
      return;
    }
    setSwitching(true);
    await activateNode(node.id);
    setSwitching(false);
    on_close();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && on_close()}>
      <DialogContent size="lg">
        <DialogHeader
          title="分支结构"
          description="点击任意消息可切换到该支线的最新位置；当前活跃路径以强调色标出。编辑后的复制子树也在这里，可回看旧支线。"
        />
        <DialogBody>
          {is_generating ? (
            <p className="mb-2 rounded-control bg-accent-soft px-2.5 py-2 text-[12.5px] text-accent">
              生成过程中暂不可切换分支，请等待回复结束。
            </p>
          ) : null}
          <div className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto">
            {rows.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-muted">当前会话还没有消息</p>
            ) : (
              rows.map(({ node, depth }) => {
                const is_on_active_path = active_path_ids.has(node.id);
                const is_current = node.id === active_node_id;
                const preview = node.content.replace(/\s+/g, " ").trim() || "（空消息）";
                return (
                  <button
                    key={node.id}
                    type="button"
                    aria-current={is_current ? "true" : undefined}
                    disabled={is_generating || is_switching}
                    title={is_generating ? "生成过程中暂不可切换分支" : "切换到此分支"}
                    onClick={() => void handleSelect(node)}
                    style={{ paddingLeft: `${8 + depth * 14}px` }}
                    className={cn(
                      "flex w-full touch:min-h-11 items-start gap-2 rounded-control py-1.5 pr-2.5 text-left",
                      "transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60",
                      is_on_active_path && "bg-surface",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-1.5 size-1.5 shrink-0 rounded-full",
                        is_on_active_path ? "bg-accent" : "bg-line-strong",
                      )}
                    />
                    <span className="shrink-0 text-[11.5px] text-muted">
                      {ROLE_LABEL[node.role]}
                    </span>
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate text-[13px]",
                        is_on_active_path ? "text-fg" : "text-fg-soft",
                      )}
                    >
                      {preview}
                    </span>
                    {is_current ? (
                      <span className="shrink-0 rounded-pill bg-accent-soft px-1.5 text-[10.5px] text-accent">
                        当前
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={on_close}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
