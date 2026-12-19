import { Camera, FileUp, Image as ImageIcon } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { canCapturePhoto, type AttachmentSource } from "@/api/document_api";
import { Dialog, DialogContent } from "@/ui/primitives/dialog";

export interface AttachmentSheetProps {
  open: boolean;
  on_open_change: (open: boolean) => void;
  on_pick: (source: AttachmentSource) => void;
  disabled?: boolean;
}

/**
 * 加号点开后的矮抽屉：上传文件 / 图片 / 拍摄。
 *
 * 桌面端没有系统相机，「拍摄」只在原生桥存在时出现。
 */
export function AttachmentSheet({
  open,
  on_open_change,
  on_pick,
  disabled = false,
}: AttachmentSheetProps) {
  const show_camera = canCapturePhoto();

  function choose(source: AttachmentSource): void {
    on_open_change(false);
    on_pick(source);
  }

  return (
    <Dialog open={open} onOpenChange={on_open_change}>
      <DialogContent size="sm">
        <div className="flex flex-col gap-1 px-2 pb-[calc(var(--safe-bottom)+12px)] pt-1">
          <AttachmentOption
            icon={<FileUp size={19} />}
            label="上传文件"
            description="文档、表格、PDF 或任意文本"
            disabled={disabled}
            onClick={() => choose("file")}
          />
          <AttachmentOption
            icon={<ImageIcon size={19} />}
            label="图片"
            description="照片或截图，随消息一起发送"
            disabled={disabled}
            onClick={() => choose("image")}
          />
          {show_camera ? (
            <AttachmentOption
              icon={<Camera size={19} />}
              label="拍摄"
              description="打开相机拍一张"
              disabled={disabled}
              onClick={() => choose("camera")}
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function AttachmentOption({
  icon,
  label,
  description,
  disabled,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  description: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex w-full touch:min-h-13 items-center gap-3 rounded-control px-3 py-2.5 text-left",
        "transition-colors duration-[var(--duration-instant)] hover:bg-hover",
        "disabled:cursor-not-allowed disabled:opacity-50",
      )}
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-[15px] text-fg">{label}</span>
        <span className="truncate text-[12.5px] text-muted">{description}</span>
      </span>
    </button>
  );
}
