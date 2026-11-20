import type { ConversationNode } from "@/types/domain";
import { Button } from "@/shared/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader } from "@/shared/ui/dialog";

export interface DeleteMessageDialogProps {
  node: ConversationNode | null;
  descendant_count: number;
  is_deleting: boolean;
  on_cancel: () => void;
  on_confirm: () => void;
}

/** 删除确认：明确提示将一并删除的后续消息数量。 */
export function DeleteMessageDialog({
  node,
  descendant_count,
  is_deleting,
  on_cancel,
  on_confirm,
}: DeleteMessageDialogProps) {
  const description =
    descendant_count > 0
      ? `该消息及其之后 ${descendant_count} 条消息将被删除，无法恢复。若当前活跃消息在其中，将自动回退到父节点。`
      : "该消息将被删除，无法恢复。若它是当前活跃消息，将回退到父节点。";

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
        <DialogHeader title="删除消息" description={description} />
        <DialogFooter>
          <Button variant="secondary" onClick={on_cancel}>
            取消
          </Button>
          <Button variant="danger" disabled={is_deleting} onClick={on_confirm}>
            {is_deleting ? "删除中…" : "删除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
