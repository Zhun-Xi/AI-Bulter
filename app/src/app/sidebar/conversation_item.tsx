import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  ArrowUpRight,
  Check,
  Folder,
  FolderInput,
  ListChecks,
  Pencil,
  Pin,
  PinOff,
  Trash,
} from "lucide-react";
import type { ConversationSummary } from "@/types/domain";
import { formatConversationTime } from "@/shared/lib/format_time";
import { cn } from "@/shared/lib/cn";
import { useChatStore } from "@/stores/chat_store";
import { useSessionStore } from "@/stores/session_store";
import {
  markConversationTarget,
  requestFreshNewSession,
  useChatTargetStore,
} from "@/features/home/chat_target_store";
import { Button } from "@/ui/primitives/button";
import { Badge } from "@/ui/primitives/badge";
import { TextInput } from "@/ui/primitives/input";
import { Alert } from "@/ui/primitives/alert";
import { Menu, MenuContent, MenuItem, MenuSeparator } from "@/ui/primitives/menu";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { SidebarFormSheet } from "./sidebar_form_sheet";
import { SidebarRowMenuTrigger } from "./sidebar_row_action";
import { SIDEBAR_ROW_X } from "./sidebar_geometry";

const LONG_PRESS_MS = 500;

export interface ConversationItemProps {
  conversation: ConversationSummary;
  is_active: boolean;
  on_navigate?: () => void;
  is_selecting?: boolean;
  is_selected?: boolean;
  on_toggle_select?: (conversation_id: string) => void;
  on_enter_select?: (conversation_id: string) => void;
}

export function ConversationItem({
  conversation,
  is_active,
  on_navigate,
  is_selecting = false,
  is_selected = false,
  on_toggle_select,
  on_enter_select,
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
    markConversationTarget(conversation.id);
    on_navigate?.();
    navigate(`/chat/${conversation.id}`);
  }

  function handleClick(event: MouseEvent<HTMLDivElement>): void {
    // 只排除行内控件（「…」按钮）和从本行 portal 出去的菜单/弹窗（React 事件仍按树冒泡到这里）。
    // 注意不能用 closest 直接匹配后直接 return：桌面会话抽屉外层本身就是 role="dialog" 的
    // DOM 祖先，会被 closest 命中导致整行点击失效。外层祖先容器必须放行。
    const row = event.currentTarget;
    const target = event.target as HTMLElement | null;
    const excluded = target?.closest?.(
      '[role="menu"], [role="dialog"], [role="alertdialog"], [data-row-action]',
    );
    if (excluded) {
      const is_outer_ancestor = excluded !== row && excluded.contains(row);
      if (!is_outer_ancestor) {
        return;
      }
    }
    if (suppress_click.current) {
      suppress_click.current = false;
      return;
    }
    if (is_selecting) {
      on_toggle_select?.(conversation.id);
      return;
    }
    openConversation();
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (is_selecting || event.pointerType === "mouse") {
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

  async function handleRename(): Promise<void> {
    const next_title = title_draft.trim();
    if (!next_title || next_title === conversation.title) {
      setRenameOpen(false);
      return;
    }
    if (await rename(conversation.id, next_title)) {
      setRenameOpen(false);
    }
  }

  async function handleDelete(): Promise<void> {
    const was_target = useChatTargetStore.getState().target;
    if (!(await remove(conversation.id))) {
      return;
    }
    if (was_target.type === "conversation" && was_target.id === conversation.id) {
      requestFreshNewSession();
    }
    setDeleteOpen(false);
    if (
      location.pathname === `/chat/${conversation.id}` ||
      (location.pathname === "/chat" && was_target.type === "conversation" && was_target.id === conversation.id)
    ) {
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
        role={is_selecting ? "checkbox" : "button"}
        tabIndex={0}
        aria-checked={is_selecting ? is_selected : undefined}
        aria-current={!is_selecting && is_active ? "page" : undefined}
        onClick={handleClick}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (is_selecting) {
              on_toggle_select?.(conversation.id);
            } else {
              openConversation();
            }
          }
        }}
        onPointerDown={handlePointerDown}
        onPointerUp={clearLongPress}
        onPointerLeave={clearLongPress}
        onPointerCancel={clearLongPress}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!is_selecting) {
            setMenuOpen(true);
          }
        }}
        className={cn(
          "group relative grid min-h-10 touch:min-h-11 w-full min-w-0 cursor-pointer select-none grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 rounded-control py-1.5",
          SIDEBAR_ROW_X,
          "text-[14px] text-fg-soft transition-colors duration-[var(--duration-instant)] hover:bg-hover hover:text-fg",
          !is_selecting && is_active && "bg-accent-soft font-medium text-accent hover:bg-accent-soft hover:text-accent",
          is_selecting && is_selected && "bg-accent-soft text-accent hover:bg-accent-soft",
        )}
      >
        <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2">
          {is_selecting ? (
            <span
              aria-hidden="true"
              className={cn(
                "inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px] transition-colors",
                is_selected ? "bg-accent text-accent-fg" : "border border-fg/20 bg-transparent",
              )}
            >
              {is_selected ? <Check size={12} strokeWidth={3} /> : null}
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate">{conversation.title}</span>
          {is_generating ? (
            <span
              role="status"
              aria-label="正在生成回复"
              title="正在生成回复"
              className="status-dot-pulse size-1.5 shrink-0 rounded-full bg-accent"
            />
          ) : null}
          {conversation.isTemp ? <Badge tone="accent">临时</Badge> : null}
        </div>
        {/*
         * 时间与「…」都贴 item 容器内容的右缘（right: padding-right = 10px）：
         * 桌面未悬停显示时间，悬停 / 聚焦时时间渐隐、同一位置的「…」出现。
         * 触控端没有悬停：时间落到标题下方的第二行，右侧常显「…」。
         */}
        <span
          className={cn(
            "col-start-2 row-start-1 min-w-7 shrink-0 whitespace-nowrap text-right tabular-nums text-[11px] text-muted",
            "transition-opacity duration-[var(--duration-instant)]",
            "md:fine:group-hover:opacity-0 md:fine:group-focus-within:opacity-0",
            "touch:col-start-1 touch:row-start-2 touch:mt-0.5 touch:min-w-0 touch:text-left",
          )}
        >
          {formatConversationTime(conversation.lastMessageAt)}
        </span>

        {!is_selecting ? (
        <Menu open={is_menu_open} onOpenChange={setMenuOpen}>
          <SidebarRowMenuTrigger
            label="会话操作"
            data-row-action=""
            onPointerDown={(event) => event.stopPropagation()}
            className={cn(
              "absolute right-2.5 top-1/2 -translate-y-1/2 transition-opacity",
              // 触控 / 窄屏没有悬停：入口常显，回到右侧网格列并纵向居中。
              "opacity-0 focus-visible:opacity-100 group-hover:opacity-100",
              "touch:static touch:right-auto touch:top-auto touch:translate-y-0",
              "touch:col-start-2 touch:row-start-1 touch:row-span-2 touch:self-center touch:opacity-100",
            )}
          />
          <MenuContent align="end">
            {conversation.isTemp ? (
              <MenuItem onSelect={() => void handleConvertTemp()}>
                <ArrowUpRight size={15} />
                转为正式
              </MenuItem>
            ) : null}
            <MenuItem
              onSelect={() => {
                setTitleDraft(conversation.title);
                setRenameOpen(true);
              }}
            >
              <Pencil size={15} />
              重命名
            </MenuItem>
            <MenuItem onSelect={() => void togglePin(conversation.id)}>
              {conversation.isPinned ? <PinOff size={15} /> : <Pin size={15} />}
              {conversation.isPinned ? "取消置顶" : "置顶"}
            </MenuItem>
            {!conversation.isTemp ? (
              <MenuItem onSelect={() => setMoveOpen(true)}>
                <FolderInput size={15} />
                移动到文件夹
              </MenuItem>
            ) : null}
            <MenuItem onSelect={() => on_enter_select?.(conversation.id)}>
              <ListChecks size={15} />
              多选
            </MenuItem>
            <MenuSeparator />
            <MenuItem tone="danger" onSelect={() => setDeleteOpen(true)}>
              <Trash size={15} />
              删除
            </MenuItem>
          </MenuContent>
        </Menu>
        ) : null}
      </div>

      <SidebarFormSheet
        open={is_rename_open}
        onOpenChange={setRenameOpen}
        title="重命名会话"
        description="修改后立即生效。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!title_draft.trim()}
              onClick={() => void handleRename()}
            >
              保存
            </Button>
          </>
        }
      >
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
      </SidebarFormSheet>

      <Alert
        open={is_delete_open}
        onOpenChange={setDeleteOpen}
        title="删除会话"
        description={`「${conversation.title}」及其全部消息将被删除，无法恢复。`}
        actions={[
          { label: "取消", variant: "cancel", onClick: () => setDeleteOpen(false) },
          { label: "删除", variant: "destructive", onClick: () => void handleDelete() },
        ]}
      />

      <SidebarFormSheet
        open={is_move_open}
        onOpenChange={setMoveOpen}
        title="移动到文件夹"
        description="选择「不归类」可把会话移回「最近」。"
        footer={
          <Button variant="ghost" onClick={() => setMoveOpen(false)}>
            取消
          </Button>
        }
      >
        <div className="flex flex-col gap-1">
          <button
            type="button"
            onClick={() => void handleMoveToFolder(null)}
            className={cn(
              "flex touch:min-h-11 items-center gap-2 rounded-control px-2.5 py-2 text-left text-[14px] text-fg transition-colors hover:bg-hover",
              conversation.folderId === null &&
                "bg-accent-soft font-medium text-accent hover:bg-accent-soft",
            )}
          >
            <Folder size={15} className="text-muted" />
            <span className="flex-1">不归类</span>
            {conversation.folderId === null ? <Check size={15} className="text-accent" /> : null}
          </button>
          {folders.map((folder) => (
            <button
              key={folder.id}
              type="button"
              onClick={() => void handleMoveToFolder(folder.id)}
              className={cn(
                "flex touch:min-h-11 items-center gap-2 rounded-control px-2.5 py-2 text-left text-[14px] text-fg transition-colors hover:bg-hover",
                conversation.folderId === folder.id &&
                  "bg-accent-soft font-medium text-accent hover:bg-accent-soft",
              )}
            >
              <Folder size={15} className="text-muted" />
              <span className="min-w-0 flex-1 truncate">{folder.name}</span>
              {conversation.folderId === folder.id ? (
                <Check size={15} className="text-accent" />
              ) : null}
            </button>
          ))}
          {folders.length === 0 ? (
            <p className="px-2.5 py-2 text-[13px] text-muted">
              还没有文件夹，可在侧栏新建。
            </p>
          ) : null}
        </div>
      </SidebarFormSheet>
    </>
  );
}
