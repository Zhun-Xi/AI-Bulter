import { useState } from "react";
import { Archive, ArchiveRestore, FileText, Pencil, Trash2 } from "lucide-react";
import type { MemoryCategory, MemoryRecord } from "@/types/domain";
import type { CreateMemoryResult } from "@/api/memory_api";
import { cn } from "@/shared/lib/cn";
import { formatDateTime, formatMonthDay } from "@/shared/lib/format_datetime";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { Badge } from "@/ui/primitives/badge";
import { Button, IconButton } from "@/ui/primitives/button";
import { Field, TextArea } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import { Sheet } from "@/ui/primitives/sheet";
import { CATEGORY_LABELS, SOURCE_LABELS } from "./memory_filters";

const CONTENT_MAX_CHARS = 2000;
const DAY_MS = 86_400_000;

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

/** 新建 / 编辑记忆（Sheet）：内容 + 分类；新建时处理「已存在相同内容」的分支。 */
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
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !is_saving) {
          on_close();
        }
      }}
      close_on_mask_click={!is_saving}
      title={is_edit ? "编辑记忆" : "新建记忆"}
      desktop_width_class="max-w-[500px]"
    >
      <div className="flex flex-col gap-4 px-5 pb-5 pt-1">
        <p className="text-[12.5px] leading-relaxed text-muted">
          {is_edit
            ? "修改内容或分类后保存，变更历史会记录本次更新。"
            : "手动创建的记忆不会保存原始依据（用户提示词）。"}
        </p>

        {duplicate ? (
          <div role="status" className="flex flex-col gap-2 rounded-control bg-fg/[0.045] px-3.5 py-3">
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

        <div className="flex items-center justify-end gap-2 pt-1">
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
              <Button variant="ghost" disabled={is_saving} onClick={on_close}>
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
        </div>
      </div>
    </Sheet>
  );
}

export interface MemoryRowProps {
  memory: MemoryRecord;
  on_open: () => void;
  on_edit?: () => void;
  on_toggle_status?: () => void;
  on_delete?: () => void;
  is_status_saving?: boolean;
}

/**
 * 记忆列表行：
 * - 正文优先，常态隐藏「活跃」冗余标签，仅对「归档」态打灰标并柔化正文色；
 * - 右侧显示相对更新时间，桌面端 hover / focus-within 时平滑浮现快捷操作。
 */
export function MemoryRow({
  memory,
  on_open,
  on_edit,
  on_toggle_status,
  on_delete,
  is_status_saving = false,
}: MemoryRowProps) {
  const is_archived = memory.status === "archived";
  const has_quick_actions = Boolean(on_edit || on_toggle_status || on_delete);

  return (
    <div
      className={cn(
        "group relative flex w-full items-start gap-3 px-4 py-3.5",
        "transition-colors duration-[var(--duration-instant)] hover:bg-hover",
      )}
    >
      <button
        type="button"
        onClick={on_open}
        className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-[6px] text-left touch:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <span
          className={cn(
            "line-clamp-2 whitespace-pre-wrap break-words text-[14.5px] leading-relaxed",
            is_archived ? "text-fg-soft" : "text-fg",
          )}
        >
          {memory.content}
        </span>

        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
          {is_archived ? <Badge tone="neutral">已归档</Badge> : null}
          <Badge tone="neutral">{CATEGORY_LABELS[memory.category]}</Badge>
          <span>{SOURCE_LABELS[memory.source]}</span>
          {memory.evidence.length > 0 ? (
            <span className="inline-flex items-center gap-1 text-accent">
              <FileText size={11} aria-hidden="true" />
              <span className="tabular-nums">原始依据 {memory.evidence.length}</span>
            </span>
          ) : null}
        </span>
      </button>

      {/* 右侧时间与桌面悬停快捷操作 */}
      <div className="relative flex shrink-0 items-center justify-end self-start pt-0.5">
        <time
          dateTime={new Date(memory.updatedAt).toISOString()}
          title={`更新于 ${formatDateTime(memory.updatedAt)}`}
          className={cn(
            "tabular-nums text-[12px] text-muted transition-opacity duration-[var(--duration-instant)]",
            has_quick_actions && "fine:group-hover:opacity-0 fine:group-focus-within:opacity-0",
          )}
        >
          {formatRelativeMemoryTime(memory.updatedAt)}
        </time>

        {has_quick_actions ? (
          <div
            className={cn(
              "pointer-events-none absolute right-0 top-1/2 hidden -translate-y-1/2 items-center gap-0.5 opacity-0",
              "transition-opacity duration-[var(--duration-instant)]",
              "fine:flex fine:group-hover:pointer-events-auto fine:group-hover:opacity-100 fine:group-focus-within:pointer-events-auto fine:group-focus-within:opacity-100",
            )}
          >
            {on_edit ? (
              <IconButton label="编辑" size="xs" onClick={on_edit}>
                <Pencil size={13} />
              </IconButton>
            ) : null}
            {on_toggle_status ? (
              <IconButton
                label={is_archived ? "恢复为活跃" : "归档"}
                size="xs"
                disabled={is_status_saving}
                onClick={on_toggle_status}
              >
                {is_archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
              </IconButton>
            ) : null}
            {on_delete ? (
              <IconButton
                label="删除"
                size="xs"
                className="text-fg-soft hover:bg-danger-soft hover:text-danger"
                onClick={on_delete}
              >
                <Trash2 size={13} />
              </IconButton>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function formatRelativeMemoryTime(timestamp: number): string {
  const now = new Date();
  const today_start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff_ms = now.getTime() - timestamp;

  if (diff_ms < 60_000) {
    return "刚刚";
  }
  if (diff_ms < 3_600_000) {
    return `${Math.max(1, Math.floor(diff_ms / 60_000))} 分钟前`;
  }
  if (timestamp >= today_start) {
    return `${Math.max(1, Math.floor(diff_ms / 3_600_000))} 小时前`;
  }
  if (timestamp >= today_start - DAY_MS) {
    return "昨天";
  }
  if (timestamp >= today_start - 6 * DAY_MS) {
    const days = Math.max(2, Math.floor((today_start - timestamp) / DAY_MS) + 1);
    return `${days} 天前`;
  }
  const date = new Date(timestamp);
  if (date.getFullYear() === now.getFullYear()) {
    return formatMonthDay(timestamp);
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
