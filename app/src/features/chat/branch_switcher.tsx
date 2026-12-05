import { useMemo } from "react";
import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { selectBranchInfo, useChatStore } from "@/stores/chat_store";
import { cn } from "@/shared/lib/cn";

export interface BranchSwitcherProps {
  node_id: string;
  /** 生成中禁用切换，避免快照刷新打断流式渲染。 */
  disabled: boolean;
}

/** 兄弟分支切换器：仅有多个兄弟时显示 `‹ n/m ›`。 */
export function BranchSwitcher({ node_id, disabled }: BranchSwitcherProps) {
  const nodes = useChatStore((state) => state.nodes);
  const activateNode = useChatStore((state) => state.activateNode);
  const branch = useMemo(() => selectBranchInfo({ nodes }, node_id), [nodes, node_id]);

  if (!branch || branch.sibling_count <= 1) {
    return null;
  }

  const current_index = branch.sibling_index - 1;
  const previous_id = current_index > 0 ? branch.sibling_ids[current_index - 1] : null;
  const next_id =
    current_index < branch.sibling_ids.length - 1
      ? branch.sibling_ids[current_index + 1]
      : null;
  const disabled_hint = disabled ? "生成中暂不可切换分支" : undefined;

  return (
    <div className="flex items-center gap-0.5 rounded-full bg-canvas px-0.5 text-[10.5px] text-muted">
      <BranchSwitchButton
        label="上一个分支"
        title={disabled_hint}
        disabled={disabled || !previous_id}
        onClick={() => {
          if (previous_id) {
            void activateNode(previous_id);
          }
        }}
      >
        <ChevronLeft size={13} />
      </BranchSwitchButton>
      <span className="min-w-6 text-center tabular-nums">
        {branch.sibling_index}/{branch.sibling_count}
      </span>
      <BranchSwitchButton
        label="下一个分支"
        title={disabled_hint}
        disabled={disabled || !next_id}
        onClick={() => {
          if (next_id) {
            void activateNode(next_id);
          }
        }}
      >
        <ChevronRight size={14} />
      </BranchSwitchButton>
    </div>
  );
}

function BranchSwitchButton({
  label,
  title,
  disabled,
  onClick,
  children,
}: {
  label: string;
  title?: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex size-6 touch:min-h-11 touch:min-w-11 shrink-0 items-center justify-center rounded-full text-muted",
        "hover:bg-bg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
      )}
    >
      {children}
    </button>
  );
}
