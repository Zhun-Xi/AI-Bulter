import { useMemo } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useChatStore, selectBranchInfo } from "@/stores/chat_store";

export interface BranchSwitcherProps {
  node_id: string;
  disabled: boolean;
}

/** 同一父节点下有多条分支时，显示 `n/m` 并允许左右切换。 */
export function BranchSwitcher({ node_id, disabled }: BranchSwitcherProps) {
  // 只订阅 nodes 本身，再在组件里算分支信息：
  // zustand 的选择器要返回稳定引用，直接返回算出来的新对象会触发无限重渲染。
  const nodes = useChatStore((state) => state.nodes);
  const activateNode = useChatStore((state) => state.activateNode);
  const branch_info = useMemo(() => selectBranchInfo({ nodes }, node_id), [nodes, node_id]);

  if (!branch_info || branch_info.sibling_count <= 1) {
    return null;
  }

  const { sibling_ids, sibling_index, sibling_count } = branch_info;
  const is_first = sibling_index <= 1;
  const is_last = sibling_index >= sibling_count;

  return (
    <span className="inline-flex items-center gap-0.5 rounded-pill bg-hover px-1">
      <button
        type="button"
        aria-label="上一个分支"
        disabled={disabled || is_first}
        title={disabled ? "生成中暂不可切换分支" : "上一个分支"}
        onClick={() => void activateNode(sibling_ids[sibling_index - 2])}
        className={cn(
          "inline-flex size-6 touch:size-11 items-center justify-center rounded-full text-fg-soft",
          "transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-35",
        )}
      >
        <ChevronLeft size={13} />
      </button>
      <span className="tabular-nums text-[11px] text-muted">
        {sibling_index}/{sibling_count}
      </span>
      <button
        type="button"
        aria-label="下一个分支"
        disabled={disabled || is_last}
        title={disabled ? "生成中暂不可切换分支" : "下一个分支"}
        onClick={() => void activateNode(sibling_ids[sibling_index])}
        className={cn(
          "inline-flex size-6 touch:size-11 items-center justify-center rounded-full text-fg-soft",
          "transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-35",
        )}
      >
        <ChevronRight size={13} />
      </button>
    </span>
  );
}
