import type { ConversationNode } from "@/types/domain";

/** 兄弟分支信息，供 `n/m` 切换器使用。 */
export interface BranchInfo {
  sibling_ids: string[];
  /** 1-based 序号。 */
  sibling_index: number;
  sibling_count: number;
  child_count: number;
}

function sortSiblings(nodes: ConversationNode[]): ConversationNode[] {
  return [...nodes].sort((left, right) => left.seq - right.seq || left.createdAt - right.createdAt);
}

/** 列出同一父节点下的兄弟节点（按 seq 升序）。 */
export function listSiblingNodes(
  nodes: ConversationNode[],
  parent_id: string | null,
): ConversationNode[] {
  return sortSiblings(nodes.filter((node) => node.parentId === parent_id));
}

/** 统计某节点的直接子节点数量。 */
export function countChildNodes(nodes: ConversationNode[], node_id: string): number {
  return nodes.filter((node) => node.parentId === node_id).length;
}

/** 给定节点 id，返回其兄弟序号与子节点数量；节点不存在时返回 null。 */
export function findBranchInfo(nodes: ConversationNode[], node_id: string): BranchInfo | null {
  const node = nodes.find((item) => item.id === node_id);
  if (!node) {
    return null;
  }
  const siblings = listSiblingNodes(nodes, node.parentId);
  const index = siblings.findIndex((item) => item.id === node_id);
  return {
    sibling_ids: siblings.map((item) => item.id),
    sibling_index: index + 1,
    sibling_count: siblings.length,
    child_count: countChildNodes(nodes, node_id),
  };
}

/** 从某节点出发，取该分支下 updatedAt 最新的叶子节点。 */
export function findLatestLeaf(
  nodes: ConversationNode[],
  node_id: string,
): ConversationNode | null {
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

  const leaves = nodes.filter(
    (node) =>
      subtree_ids.has(node.id) && !nodes.some((candidate) => candidate.parentId === node.id),
  );
  if (leaves.length === 0) {
    return null;
  }
  return leaves.reduce((latest, candidate) =>
    candidate.updatedAt > latest.updatedAt ||
    (candidate.updatedAt === latest.updatedAt && candidate.seq > latest.seq)
      ? candidate
      : latest,
  );
}

/** 当前分支消息链：从活跃节点回溯到根，按时间正序返回。 */
export function buildActivePath(
  nodes: ConversationNode[],
  active_node_id: string | null,
): ConversationNode[] {
  if (!active_node_id) {
    return [];
  }
  const node_index = new Map(nodes.map((node) => [node.id, node]));
  const path: ConversationNode[] = [];
  let cursor: string | null = active_node_id;
  while (cursor) {
    const node = node_index.get(cursor);
    if (!node) {
      break;
    }
    path.push(node);
    cursor = node.parentId;
  }
  path.reverse();
  return path;
}
