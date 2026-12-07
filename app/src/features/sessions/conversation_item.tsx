import { useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  ArrowUpRight,
  Check,
  Ellipsis,
  Folder,
  FolderInput,
  Pencil,
  Pin,
  PinOff,
  Trash,
} from "lucide-react";
import type { ConversationSummary } from "@/types/domain";
import { formatRelativeTime } from "@/shared/lib/format_time";
import { navigateWithTransition } from "@/shared/lib/navigate_with_transition";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown_menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";
import { Button } from "@/shared/ui/button";
import { TextInput } from "@/shared/ui/text_input";
import { useChatStore } from "@/stores/chat_store";
import { useSessionStore } from "@/stores/session_store";

const LONG_PRESS_MS = 500;

export interface ConversationItemProps {
  conversation: ConversationSummary;
  is_active: boolean;
  onNavigate?: () => void;
}

export function ConversationItem({
  conversation,
  is_active,
  onNavigate,
}: ConversationItemProps) {
  const is_narrow = useIsNarrow();
  const navigate = useNavigate();
  const location = useLocation();
  const select = useSessionStore((state) => state.select);
  const rename = useSessionStore((state) => state.rename);
  const remove = useSessionStore((state) => state.remove);
  const togglePin = useSessionStore((state) => state.togglePin);
  const convertTemp = useSessionStore((state) => state.convertTemp);
  const folders = useSessionStore((state) => state.folders);
  const moveToFolder = useSessionStore((state) => state.moveToFolder);
  // 后台生成标记：以后端 list_active_generations 为唯一权威，切走/切回/刷新一致。
  const is_generating = useChatStore((state) =>
    state.active_generation_ids.includes(conversation.id),
  );

  const [is_menu_open, setMenuOpen] = useState(false);
  const [is_rename_open, setRenameOpen] = useState(false);
  const [is_delete_open, setDeleteOpen] = useState(false);
  const [is_move_open, setMoveOpen] = useState(false);
  const [title_draft, setTitleDraft] = useState(conversation.title);
  const long_press_timer = useRef<number | null>(null);
  const suppress_click = useRef(false);

  useEffect(() => {
    return () => {
      if (long_press_timer.current !== null) {
        window.clearTimeout(long_press_timer.current);
      }
    };
  }, []);

  function openConversation(): void {
    select(conversation.id);
    onNavigate?.();
    // 带 View Transition：会话标题会从侧栏位置滑到页头位置。
    navigateWithTransition(navigate, `/chat/${conversation.id}`);
  }

  function handleClick(event: ReactMouseEvent<HTMLDivElement>): void {
    // 菜单项、弹窗与「…」按钮在 JSX 上都嵌在这一行内部：
    // Radix 的 Portal 只改变 DOM 位置，React 事件仍按组件树冒泡到这里的 onClick。
    // 不拦的话，点菜单里的「删除」会先打开确认框、再被这一跳导航走，确认框随侧栏卸载消失。
    if (
      (event.target as HTMLElement | null)?.closest?.(
        '[role="menu"], [role="dialog"], [data-row-action]',
      )
    ) {
      return;
    }
    if (suppress_click.current) {
      suppress_click.current = false;
      return;
    }
    openConversation();
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.pointerType === "mouse") {
      return;
    }
    suppress_click.current = false;
    if (long_press_timer.current !== null) {
      window.clearTimeout(long_press_timer.current);
    }
    long_press_timer.current = window.setTimeout(() => {
      suppress_click.current = true;
      setMenuOpen(true);
    }, LONG_PRESS_MS);
  }

  function clearLongPress(): void {
    if (long_press_timer.current !== null) {
      window.clearTimeout(long_press_timer.current);
      long_press_timer.current = null;
    }
  }

  function handlePointerCancel(): void {
    clearLongPress();
  }

  async function handleRename(): Promise<void> {
    const next_title = title_draft.trim();
    if (!next_title || next_title === conversation.title) {
      setRenameOpen(false);
      return;
    }
    const succeeded = await rename(conversation.id, next_title);
    if (succeeded) {
      setRenameOpen(false);
    }
  }

  async function handleDelete(): Promise<void> {
    const succeeded = await remove(conversation.id);
    if (!succeeded) {
      return;
    }
    setDeleteOpen(false);
    if (location.pathname === `/chat/${conversation.id}`) {
      navigate("/chat");
    }
  }

  async function handleConvertTemp(): Promise<void> {
    const new_id = await convertTemp(conversation.id);
    if (new_id) {
      navigate(`/chat/${new_id}`);
    }
  }

  async function handleMoveToFolder(folder_id: string | null): Promise<void> {
    if (await moveToFolder(conversation.id, folder_id)) {
      setMoveOpen(false);
    }
  }

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-current={is_active ? "page" : undefined}
        onClick={handleClick}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openConversation();
          }
        }}
        onPointerDown={handlePointerDown}
        onPointerUp={clearLongPress}
        onPointerLeave={clearLongPress}
        onPointerCancel={handlePointerCancel}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
        className={cn(
          "group flex min-h-8 touch:min-h-11 w-full min-w-0 cursor-pointer select-none items-center gap-2 rounded-control px-2 py-1.5 text-[12.5px] text-[#3f444b]",
          "hover:bg-white/70 hover:text-fg",
          is_active && "bg-bg font-medium text-fg shadow-[0_1px_1px_rgba(16,24,40,.04)]",
        )}
      >
        <span
          className="min-w-0 flex-1 truncate"
          // 共享元素按断点分工，避免同一时刻出现两个同名节点：
          // 窄屏（抽屉）由会话行带名字，关闭抽屉时标题飞到页头；
          // 宽/中屏侧栏与页头同屏可见，名字只归页头，行不参与。
          data-view-transition-title={is_active && is_narrow ? "" : undefined}
        >
          {conversation.title}
        </span>
        {is_generating ? (
          <span
            role="status"
            aria-label="正在生成回复"
            title="正在生成回复"
            className="size-1.5 shrink-0 animate-pulse rounded-full bg-muted"
          />
        ) : null}
        {conversation.isTemp ? (
          <span className="shrink-0 rounded-full border border-line bg-canvas px-1.5 text-[10px] leading-4 text-muted">
            临时
          </span>
        ) : null}
        <span className="shrink-0 whitespace-nowrap tabular-nums text-[10.5px] text-muted/80 max-md:hidden group-hover:hidden">
          {formatRelativeTime(conversation.lastMessageAt)}
        </span>

        <DropdownMenu open={is_menu_open} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="会话操作"
              data-row-action=""
              onClick={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
              className={cn(
                "inline-flex size-6 touch:min-h-11 touch:min-w-11 shrink-0 items-center justify-center rounded text-muted hover:bg-canvas hover:text-fg",
                // 触控环境没有悬停：入口常显。
                "opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 touch:opacity-100",
              )}
            >
              <Ellipsis size={13} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={4}>
            {conversation.isTemp ? (
              <DropdownMenuItem onSelect={() => void handleConvertTemp()}>
                <ArrowUpRight size={14} />
                转为正式
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              onSelect={() => {
                setTitleDraft(conversation.title);
                setRenameOpen(true);
              }}
            >
              <Pencil size={14} />
              重命名
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void togglePin(conversation.id)}>
              {conversation.isPinned ? <PinOff size={14} /> : <Pin size={14} />}
              {conversation.isPinned ? "取消置顶" : "置顶"}
            </DropdownMenuItem>
            {!conversation.isTemp ? (
              <DropdownMenuItem onSelect={() => setMoveOpen(true)}>
                <FolderInput size={14} />
                移动到文件夹
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator className="my-1 h-px bg-line" />
            <DropdownMenuItem tone="danger" onSelect={() => setDeleteOpen(true)}>
              <Trash size={14} />
              删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Dialog open={is_rename_open} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader title="重命名会话" description="修改后立即生效。" />
          <TextInput
            value={title_draft}
            autoFocus={!is_narrow}
            placeholder="会话标题"
            onChange={(event) => setTitleDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void handleRename();
              }
            }}
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setRenameOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!title_draft.trim()}
              onClick={() => void handleRename()}
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={is_delete_open} onOpenChange={setDeleteOpen}>
        <DialogContent>
          <DialogHeader
            title="删除会话"
            description={`「${conversation.title}」及其全部消息将被删除，无法恢复。`}
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeleteOpen(false)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void handleDelete()}>
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={is_move_open} onOpenChange={setMoveOpen}>
        <DialogContent>
          <DialogHeader
            title="移动到文件夹"
            description="选择「不归类」可把会话移回“最近”。"
          />
          <div className="flex max-h-[320px] flex-col gap-1 overflow-y-auto py-1">
            <button
              type="button"
              onClick={() => void handleMoveToFolder(null)}
              className={cn(
                "flex items-center gap-2 rounded-control px-2.5 py-2 text-left text-[13px] text-fg hover:bg-canvas",
                conversation.folderId === null && "font-medium",
              )}
            >
              <Folder size={14} className="text-muted" />
              <span className="flex-1">不归类</span>
              {conversation.folderId === null ? (
                <Check size={14} className="text-fg" />
              ) : null}
            </button>
            {folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => void handleMoveToFolder(folder.id)}
                className={cn(
                  "flex items-center gap-2 rounded-control px-2.5 py-2 text-left text-[13px] text-fg hover:bg-canvas",
                  conversation.folderId === folder.id && "font-medium",
                )}
              >
                <Folder size={14} className="text-muted" />
                <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                {conversation.folderId === folder.id ? (
                  <Check size={14} className="text-fg" />
                ) : null}
              </button>
            ))}
            {folders.length === 0 ? (
              <p className="px-2.5 py-2 text-[12px] text-muted">
                还没有文件夹，可在侧栏新建。
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setMoveOpen(false)}>
              取消
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
