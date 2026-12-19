import { useState } from "react";
import type { MemoryCategory, MemoryRecord } from "@/types/domain";
import type { CreateMemoryResult } from "@/api/memory_api";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { Button } from "@/ui/primitives/button";
import { Field, TextArea } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { CATEGORY_LABELS } from "./memory_filters";

const CONTENT_MAX_CHARS = 2000;

export interface MemoryEditorDialogProps {
  /** 编辑模式传既有记录；新建模式不传。 */
  initial?: MemoryRecord | null;
  on_close: () => void;
  on_create: (content: string, category: MemoryCategory) => Promise<CreateMemoryResult | null>;
  on_update: (
    memory_id: string,
    content: string,
    category: MemoryCategory,
  ) => Promise<boolean>;
  is_saving: boolean;
  /** 新建时发现重复内容：打开既有记录。 */
  on_open_existing: (memory_id: string) => void;
}

/** 新建 / 编辑记忆：内容 + 分类；新建时处理「已存在相同内容」的分支。 */
export function MemoryEditorDialog({
  initial,
  on_close,
  on_create,
  on_update,
  is_saving,
  on_open_existing,
}: MemoryEditorDialogProps) {
  const is_narrow = useIsNarrow();
  const is_edit = Boolean(initial);
  const [content, setContent] = useState(initial?.content ?? "");
  const [category, setCategory] = useState<MemoryCategory>(initial?.category ?? "other");
  const [error, setError] = useState<string | null>(null);
  /** 新建时后端发现完全相同的内容：没有新建记录，改为提示用户。 */
  const [duplicate, setDuplicate] = useState<CreateMemoryResult | null>(null);

  const content_length = Array.from(content).length;
  const is_over_limit = content_length > CONTENT_MAX_CHARS;
  const is_unchanged =
    is_edit && content === initial?.content && category === initial?.category;

  function handleContentChange(next: string): void {
    const chars = Array.from(next);
    if (chars.length > CONTENT_MAX_CHARS) {
      setContent(chars.slice(0, CONTENT_MAX_CHARS).join(""));
      return;
    }
    setContent(next);
  }

  async function handleSave(): Promise<void> {
    const trimmed = content.trim();
    if (!trimmed || is_over_limit || is_saving) {
      return;
    }
    setError(null);
    if (initial) {
      const succeeded = await on_update(initial.id, trimmed, category);
      if (succeeded) {
        on_close();
      }
      return;
    }
    const result = await on_create(trimmed, category);
    if (!result) {
      return;
    }
    if (result.created) {
      on_close();
      return;
    }
    // 内容与既有记忆完全一致：本次没有新建记录，让用户决定要不要去改那一条。
    setDuplicate(result);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // 保存过程中关掉会丢状态，拦住。
        if (!open && !is_saving) {
          on_close();
        }
      }}
    >
      <DialogContent size="md">
        <DialogHeader
          title={is_edit ? "编辑记忆" : "新建记忆"}
          description={
            is_edit
              ? "修改内容或分类后保存，变更历史会记录本次更新。"
              : "手动创建的记忆不会保存原始依据（用户提示词）。"
          }
        />
        <DialogBody>
          {duplicate ? (
            <div role="status" className="flex flex-col gap-2 rounded-control bg-hover px-3 py-3">
              <p className="text-[14px] font-medium text-fg">
                {duplicate.restored ? "相同内容原本已归档，已恢复为活跃" : "已存在相同内容"}
              </p>
              <p className="text-[13px] leading-relaxed text-fg-soft">
                内容与既有记忆完全一致，本次<strong>没有新建记录</strong>。
              </p>
              <p className="text-[12.5px] leading-relaxed text-muted">
                分类仍为「{CATEGORY_LABELS[duplicate.memory.category]}」，你选择的「
                {CATEGORY_LABELS[category]}」
                {duplicate.categoryApplied
                  ? "与之相同。"
                  : "未生效——为避免覆盖已有归类，需要打开原记录后手动修改。"}
              </p>
            </div>
          ) : (
            <>
              <Field
                label="内容"
                error={error}
                hint={`${content_length}/${CONTENT_MAX_CHARS}`}
              >
                <TextArea
                  value={content}
                  rows={6}
                  autoFocus={!is_narrow}
                  aria-label="记忆内容"
                  placeholder="例如：我每周三晚上打羽毛球"
                  onChange={(event) => handleContentChange(event.target.value)}
                />
              </Field>
              <Field label="分类">
                <SelectDropdown
                  aria_label="记忆分类"
                  value={category}
                  options={(Object.keys(CATEGORY_LABELS) as MemoryCategory[]).map((value) => ({
                    value,
                    label: CATEGORY_LABELS[value],
                  }))}
                  onChange={(value) => setCategory(value as MemoryCategory)}
                />
              </Field>
              {is_over_limit ? (
                <p className="text-[12px] text-danger">已截断到 {CONTENT_MAX_CHARS} 字符上限</p>
              ) : null}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {duplicate ? (
            <>
              <Button variant="ghost" onClick={on_close}>
                取消
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  on_open_existing(duplicate.memory.id);
                  on_close();
                }}
              >
                打开原记录
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={on_close}>
                取消
              </Button>
              <Button
                variant="primary"
                disabled={!content.trim() || is_over_limit || is_saving || is_unchanged}
                onClick={() => void handleSave()}
              >
                {is_saving ? "保存中…" : "保存"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 记忆列表里的一行。 */
export function MemoryRow({
  memory,
  on_open,
}: {
  memory: MemoryRecord;
  on_open: () => void;
}) {
  return (
    <button
      type="button"
      onClick={on_open}
      className={cn(
        "flex w-full touch:min-h-12 flex-col gap-1 px-4 py-3 text-left",
        "transition-colors duration-[var(--duration-instant)] hover:bg-hover",
      )}
    >
      <span className="line-clamp-2 whitespace-pre-wrap break-words text-[14.5px] leading-relaxed text-fg">
        {memory.content}
      </span>
      <span className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted">
        <span
          className={cn(
            "rounded-pill px-2 py-0.5",
            memory.status === "active"
              ? "bg-accent-soft text-accent"
              : "bg-hover text-fg-soft",
          )}
        >
          {memory.status === "active" ? "活跃" : "归档"}
        </span>
        <span className="rounded-pill bg-hover px-2 py-0.5">
          {CATEGORY_LABELS[memory.category]}
        </span>
        <span>{memory.source === "manual" ? "手动" : memory.source === "dialog" ? "对话" : memory.source === "document" ? "文档" : "AI"}</span>
        {memory.evidence.length > 0 ? (
          <span className="text-accent">原始依据 {memory.evidence.length}</span>
        ) : null}
      </span>
    </button>
  );
}
