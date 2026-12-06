import { useEffect, useState } from "react";
import type { ConversationNode } from "@/types/domain";
import { Button } from "@/shared/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader } from "@/shared/ui/dialog";
import { TextArea } from "@/shared/ui/text_area";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";

export interface EditMessageDialogProps {
  node: ConversationNode | null;
  is_saving: boolean;
  on_cancel: () => void;
  on_confirm: (content: string) => void;
}

/** 编辑任意消息：保存后复制该节点之后的子树形成新支线。 */
export function EditMessageDialog({
  node,
  is_saving,
  on_cancel,
  on_confirm,
}: EditMessageDialogProps) {
  const is_narrow = useIsNarrow();
  const [draft, setDraft] = useState("");

  useEffect(() => {
    setDraft(node?.content ?? "");
  }, [node]);

  const trimmed = draft.trim();
  const is_unchanged = node !== null && trimmed === node.content.trim();

  return (
    <Dialog
      open={node !== null}
      onOpenChange={(next_open) => {
        if (!next_open) {
          on_cancel();
        }
      }}
    >
      <DialogContent>
        <DialogHeader
          title="编辑消息"
          description="保存后将复制该节点之后的内容形成一条新支线，原支线完整保留；新支线停在修改后的这条消息上。"
        />
        <TextArea
          value={draft}
          rows={6}
          autoFocus={!is_narrow}
          placeholder="输入消息内容"
          onChange={(event) => setDraft(event.target.value)}
        />
        <DialogFooter>
          <Button variant="secondary" onClick={on_cancel}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={!trimmed || is_unchanged || is_saving}
            title={!trimmed ? "消息内容不能为空" : undefined}
            onClick={() => on_confirm(draft)}
          >
            {is_saving ? "保存中…" : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
