import { useEffect, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import type { LucideIcon } from "lucide-react";
import app_icon_url from "@/assets/app_icon.png";
import {
  ChevronRight,
  Ellipsis,
  Folder,
  FolderPlus,
  MessageCircle,
  MessageCircleDashed,
  MessageCirclePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Search,
  Trash2,
} from "lucide-react";
import type { ConversationFolder, ConversationSummary } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { PRIMARY_NAV_ENTRIES, type PrimaryNavEntry } from "@/shared/lib/nav_entries";
import { SETTINGS_NAV_ENTRIES } from "@/shared/lib/settings_entries";
import { Button } from "@/shared/ui/button";
import { Collapse } from "@/shared/ui/collapse";
import { IconButton } from "@/shared/ui/icon_button";
import { ScrollArea } from "@/shared/ui/scroll_area";
import { Tooltip } from "@/shared/ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown_menu";
import { TextInput } from "@/shared/ui/text_input";
import { ConversationItem } from "@/features/sessions/conversation_item";
import { useComposeDraftStore } from "@/stores/compose_draft_store";
import { useSessionStore } from "@/stores/session_store";

/** 侧栏形态：对话页带会话列表，设置页只留设置导航。 */
export type SidebarVariant = "chat" | "settings";

/** 「记忆」「日程」入口：数据来自顶级导航的唯一数据源。 */
const CONTENT_NAV_ENTRIES: PrimaryNavEntry[] = PRIMARY_NAV_ENTRIES.filter(
  (entry) => entry.to !== "/chat" && !entry.to.startsWith("/settings"),
);
const SETTINGS_NAV_ENTRY: PrimaryNavEntry = PRIMARY_NAV_ENTRIES.find((entry) =>
  entry.to.startsWith("/settings"),
)!;

export interface SidebarProps {
  collapsed: boolean;
  variant?: SidebarVariant;
  /** 是否显示记忆 / 日程 / 设置等顶级入口；窄屏有底部标签栏时关掉，抽屉只管会话。 */
  show_destinations?: boolean;
  /** 宽屏折叠/展开。 */
  onToggleCollapse?: () => void;
  /** 中等宽度下展开覆盖层。 */
  onExpand?: () => void;
  /** 点击导航项后的收尾动作（关闭抽屉/覆盖层）。 */
  onNavigate?: () => void;
}

/** 侧边栏：品牌、新建、搜索、导航、会话分组与底部设置。 */
export function Sidebar({
  collapsed,
  variant = "chat",
  show_destinations = true,
  onToggleCollapse,
  onExpand,
  onNavigate,
}: SidebarProps) {
  const is_narrow = useIsNarrow();
  const conversations = useSessionStore((state) => state.conversations);
  const folders = useSessionStore((state) => state.folders);
  const query = useSessionStore((state) => state.query);
  const setQuery = useSessionStore((state) => state.setQuery);
  const refresh = useSessionStore((state) => state.refresh);
  const createFolder = useSessionStore((state) => state.createFolder);
  const renameFolder = useSessionStore((state) => state.renameFolder);
  const deleteFolder = useSessionStore((state) => state.deleteFolder);
  const current_conversation_id = useSessionStore(
    (state) => state.current_conversation_id,
  );
  const [is_settings_expanded, setSettingsExpanded] = useState(false);
  const [is_create_folder_open, setCreateFolderOpen] = useState(false);
  const [new_folder_name, setNewFolderName] = useState("");
  const [renaming_folder, setRenamingFolder] = useState<ConversationFolder | null>(
    null,
  );
  const [rename_folder_name, setRenameFolderName] = useState("");
  const [deleting_folder, setDeletingFolder] = useState<ConversationFolder | null>(
    null,
  );
  const [collapsed_folder_ids, setCollapsedFolderIds] = useState<string[]>([]);
  const is_first_query_run = useRef(true);
  const navigate = useNavigate();
  const location = useLocation();

  // 搜索防抖：停止输入 250ms 后才请求，避免每个按键都打一次列表接口。
  useEffect(() => {
    if (is_first_query_run.current) {
      is_first_query_run.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void refresh(query);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query, refresh]);

  const pinned = conversations.filter(
    (conversation) => conversation.isPinned && !conversation.isTemp,
  );
  const recent = conversations.filter(
    (conversation) => !conversation.isPinned && !conversation.isTemp && !conversation.folderId,
  );
  const temp = conversations.filter((conversation) => conversation.isTemp);
  const is_searching = query.trim().length > 0;

  function conversations_of_folder(folder_id: string): ConversationSummary[] {
    return conversations.filter(
      (conversation) =>
        !conversation.isPinned &&
        !conversation.isTemp &&
        conversation.folderId === folder_id,
    );
  }

  function toggle_folder(folder_id: string): void {
    setCollapsedFolderIds((previous) =>
      previous.includes(folder_id)
        ? previous.filter((id) => id !== folder_id)
        : [...previous, folder_id],
    );
  }

  async function handleCreateFolder(): Promise<void> {
    const name = new_folder_name.trim();
    if (!name) {
      return;
    }
    if (await createFolder(name)) {
      setNewFolderName("");
      setCreateFolderOpen(false);
    }
  }

  async function handleRenameFolder(): Promise<void> {
    if (!renaming_folder) {
      return;
    }
    const name = rename_folder_name.trim();
    if (!name) {
      return;
    }
    if (await renameFolder(renaming_folder.id, name)) {
      setRenamingFolder(null);
    }
  }

  async function handleDeleteFolder(): Promise<void> {
    if (!deleting_folder) {
      return;
    }
    if (await deleteFolder(deleting_folder.id)) {
      setDeletingFolder(null);
    }
  }

  const expand_toggle = collapsed ? (onExpand ?? onToggleCollapse) : onToggleCollapse;
  const is_settings_active = location.pathname.startsWith("/settings");

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <div
        className={cn(
          "flex items-center gap-2 pb-1 pt-2.5",
          collapsed ? "justify-center px-2" : "px-4",
        )}
      >
        {expand_toggle ? (
          <Tooltip
            content={collapsed ? "展开侧边栏" : "收起侧边栏"}
            side={collapsed ? "right" : "bottom"}
          >
            {/*
             * 徽标与折叠按钮合并成一个控件：常态显示「AI」，
             * 悬停或键盘聚焦时换成收放图标，省掉一行独立按钮。
             */}
            <button
              type="button"
              aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
              onClick={expand_toggle}
              className={cn(
                "group relative flex shrink-0 items-center justify-center overflow-hidden rounded-[8px]",
                "transition-colors",
                collapsed ? "size-9" : "size-7",
              )}
            >
              <img
                src={app_icon_url}
                alt=""
                aria-hidden="true"
                className="size-full object-contain transition-opacity duration-150 group-hover:opacity-0 group-focus-visible:opacity-0"
              />
              <span
                aria-hidden="true"
                className="absolute inset-0 flex items-center justify-center text-muted opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
              >
                {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={13} />}
              </span>
            </button>
          </Tooltip>
        ) : (
          <span
            className={cn(
              "flex shrink-0 items-center justify-center overflow-hidden rounded-[8px]",
              collapsed ? "size-9" : "size-7",
            )}
          >
            <img src={app_icon_url} alt="AI-Bulter" className="size-full object-contain" />
          </span>
        )}
      </div>

      {variant === "settings" ? (
        // 设置页只保留设置导航：不渲染新建会话、搜索、会话分组与记忆/日程入口。
        <div className="mt-2 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2">
          {SETTINGS_NAV_ENTRIES.map((entry) =>
            collapsed ? (
              <div key={entry.to} className="flex justify-center">
                <RailEntry
                  icon={entry.icon}
                  label={entry.label}
                  to={entry.to}
                  onNavigate={onNavigate}
                  variant="settings"
                />
              </div>
            ) : (
              <NavEntry
                key={entry.to}
                icon={entry.icon}
                label={entry.label}
                to={entry.to}
                onNavigate={onNavigate}
                variant="settings"
              />
            ),
          )}
        </div>
      ) : collapsed ? (
        <div className="flex flex-col items-center gap-1 px-2 pt-1">
          <NewSessionButton collapsed onNavigate={onNavigate} />
          {show_destinations ? (
            <>
              <div className="my-1 h-px w-6 bg-line" />
              {CONTENT_NAV_ENTRIES.map((entry) => (
                <RailEntry
                  key={entry.to}
                  icon={entry.icon}
                  label={entry.label}
                  to={entry.to}
                  onNavigate={onNavigate}
                />
              ))}
            </>
          ) : null}
        </div>
      ) : (
        <div className="px-2 pt-1">
          <NewSessionButton onNavigate={onNavigate} />
          <div className="relative mt-1.5 flex items-center gap-1">
            <div className="relative min-w-0 flex-1">
              <Search
                size={13}
                className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted"
              />
              <input
                value={query}
                placeholder="搜索会话"
                aria-label="搜索会话"
                className={cn(
                  "h-8 touch:min-h-11 touch:text-[16px] w-full rounded-control border border-transparent bg-transparent pl-8 pr-2 text-[12.5px] text-fg",
                  "placeholder:text-muted hover:bg-white/60",
                  "focus:border-line focus:bg-bg focus:outline-none",
                )}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
            </div>
            <Tooltip content="新建文件夹" side="bottom">
              <IconButton
                label="新建文件夹"
                size="sm"
                onClick={() => {
                  setNewFolderName("");
                  setCreateFolderOpen(true);
                }}
              >
                <FolderPlus size={15} />
              </IconButton>
            </Tooltip>
          </div>

          {show_destinations ? (
            <div className="mt-2 flex flex-col gap-0.5">
              {CONTENT_NAV_ENTRIES.map((entry) => (
                <NavEntry
                  key={entry.to}
                  icon={entry.icon}
                  label={entry.label}
                  to={entry.to}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          ) : null}
        </div>
      )}

      {variant === "settings" ? null : collapsed ? (
        <div className="flex-1" />
      ) : (
        <>
          <div className="mx-3 mt-2 h-px bg-line/80" />
          <ScrollArea className="mt-1 min-h-0 flex-1">
            <div className="flex min-w-0 flex-col gap-4 px-2 pb-3 pt-1">
              {is_searching ? (
                <SessionGroup
                  title="搜索结果"
                  conversations={conversations}
                  current_conversation_id={current_conversation_id}
                  onNavigate={onNavigate}
                  empty_text="没有匹配的会话"
                />
              ) : (
                <>
                  {pinned.length > 0 ? (
                    <SessionGroup
                      title="置顶"
                      conversations={pinned}
                      current_conversation_id={current_conversation_id}
                      onNavigate={onNavigate}
                    />
                  ) : null}
                  {folders.map((folder) => (
                    <FolderGroup
                      key={folder.id}
                      folder={folder}
                      conversations={conversations_of_folder(folder.id)}
                      current_conversation_id={current_conversation_id}
                      onNavigate={onNavigate}
                      collapsed={collapsed_folder_ids.includes(folder.id)}
                      on_toggle={() => toggle_folder(folder.id)}
                      on_rename={() => {
                        setRenamingFolder(folder);
                        setRenameFolderName(folder.name);
                      }}
                      on_delete={() => setDeletingFolder(folder)}
                    />
                  ))}
                  <SessionGroup
                    title="最近"
                    conversations={recent}
                    current_conversation_id={current_conversation_id}
                    onNavigate={onNavigate}
                    empty_text="暂无会话"
                  />
                  {temp.length > 0 ? (
                    <SessionGroup
                      title="临时会话"
                      conversations={temp}
                      current_conversation_id={current_conversation_id}
                      onNavigate={onNavigate}
                    />
                  ) : null}
                </>
              )}
            </div>
          </ScrollArea>
        </>
      )}

      {show_destinations ? (
        <div
          className={cn(
            "border-t border-line/80",
            collapsed ? "flex flex-col items-center gap-1 p-2" : "p-2",
          )}
        >
          {variant === "settings" ? (
            collapsed ? (
              <Tooltip content="返回对话" side="right">
                <NavLink
                  to="/chat"
                  onClick={onNavigate}
                  aria-label="返回对话"
                  className="inline-flex size-11 items-center justify-center rounded-control text-[#3f444b] transition-colors hover:bg-hover hover:text-fg"
                >
                  <MessageCircle size={16} />
                </NavLink>
              </Tooltip>
            ) : (
              <NavLink
                to="/chat"
                onClick={onNavigate}
                className="flex min-h-8 touch:min-h-11 items-center gap-2 rounded-control px-2 py-1.5 text-[13px] text-[#3f444b] transition-colors hover:bg-hover hover:text-fg"
              >
                <MessageCircle size={15} />
                <span className="flex-1 text-left">返回对话</span>
              </NavLink>
            )
          ) : collapsed ? (
            <RailEntry
              icon={SETTINGS_NAV_ENTRY.icon}
              label={SETTINGS_NAV_ENTRY.label}
              to={SETTINGS_NAV_ENTRY.to}
              onNavigate={onNavigate}
            />
          ) : (
            <>
              <div
                className={cn(
                  "flex items-center rounded-control",
                  is_settings_active && "bg-bg shadow-[0_1px_1px_rgba(16,24,40,.04)]",
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    onNavigate?.();
                    navigate(SETTINGS_NAV_ENTRY.to);
                  }}
                  className={cn(
                    "flex min-h-8 touch:min-h-11 flex-1 items-center gap-2 rounded-control px-2 py-1.5 text-[13px] transition-colors",
                    is_settings_active
                      ? "font-medium text-fg"
                      : "text-[#3f444b] hover:bg-hover hover:text-fg",
                  )}
                >
                  <SETTINGS_NAV_ENTRY.icon size={15} />
                  <span className="flex-1 text-left">{SETTINGS_NAV_ENTRY.label}</span>
                </button>
                <IconButton
                  label={is_settings_expanded ? "收起设置子项" : "展开设置子项"}
                  size="sm"
                  onClick={() => setSettingsExpanded((value) => !value)}
                >
                  <ChevronRight
                    size={13}
                    className={cn("transition-transform", is_settings_expanded && "rotate-90")}
                  />
                </IconButton>
              </div>
              {/* 设置子菜单展开：高度过渡，收起时 inert 挡住 Tab 焦点。 */}
              <Collapse open={is_settings_expanded}>
                <div className="mb-1 mt-0.5 flex flex-col gap-0.5 pb-1 pl-2">
                  {SETTINGS_NAV_ENTRIES.map((entry) => (
                    <NavEntry
                      key={entry.to}
                      icon={entry.icon}
                      label={entry.label}
                      to={entry.to}
                      onNavigate={onNavigate}
                      small
                    />
                  ))}
                </div>
              </Collapse>
            </>
          )}
        </div>
      ) : null}

      <Dialog open={is_create_folder_open} onOpenChange={setCreateFolderOpen}>
        <DialogContent>
          <DialogHeader
            title="新建文件夹"
            description="用文件夹归类会话；文件夹为单层结构。"
          />
          <TextInput
            value={new_folder_name}
            autoFocus={!is_narrow}
            placeholder="文件夹名称"
            onChange={(event) => setNewFolderName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void handleCreateFolder();
              }
            }}
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setCreateFolderOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!new_folder_name.trim()}
              onClick={() => void handleCreateFolder()}
            >
              创建
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={renaming_folder !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRenamingFolder(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader title="重命名文件夹" description="修改后立即生效。" />
          <TextInput
            value={rename_folder_name}
            autoFocus={!is_narrow}
            placeholder="文件夹名称"
            onChange={(event) => setRenameFolderName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void handleRenameFolder();
              }
            }}
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setRenamingFolder(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!rename_folder_name.trim()}
              onClick={() => void handleRenameFolder()}
            >
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleting_folder !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingFolder(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title="删除文件夹"
            description={
              deleting_folder
                ? `「${deleting_folder.name}」内的会话会移到“最近”，不会被删除。`
                : ""
            }
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeletingFolder(null)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void handleDeleteFolder()}>
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function NewSessionButton({
  collapsed = false,
  onNavigate,
}: {
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const draft_mode = useComposeDraftStore((state) => state.draft_mode);
  const setDraftMode = useComposeDraftStore((state) => state.setDraftMode);
  const resetDraftMode = useComposeDraftStore((state) => state.resetDraftMode);
  const is_new_session_page = location.pathname === "/chat";
  const is_temp_draft = is_new_session_page && draft_mode === "temp";
  // 标签表达「点一下会切到什么」，而不是「当前处于什么模式」：
  // 正常草稿页显示「临时会话模式」（点它进入临时模式），临时模式下显示「新建会话」（点它回到普通）。
  // 非新会话页（记忆/日程/设置）一律是「新建会话」——点它会导航回普通模式的新会话页。
  const is_normal_draft = is_new_session_page && draft_mode === "normal";
  const label = is_normal_draft ? "临时会话模式" : "新建会话";
  const is_dashed = is_normal_draft;
  const SessionIcon = is_dashed ? MessageCircleDashed : MessageCirclePlus;

  function handleClick(): void {
    if (!is_new_session_page) {
      resetDraftMode();
      onNavigate?.();
      navigate("/chat");
      return;
    }
    // 只切换输入模式，不创建会话；首条消息发出时才真正落库。
    setDraftMode(is_temp_draft ? "normal" : "temp");
  }

  if (collapsed) {
    return (
      <IconButton
        label={label}
        title={label}
        variant="secondary"
        onClick={handleClick}
        className={cn(is_dashed && "border-dashed border-line-strong")}
      >
        <SessionIcon size={18} />
      </IconButton>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <Button
        variant="secondary"
        onClick={handleClick}
        className={cn(
          "w-full justify-start gap-2 px-2 text-[13px] shadow-[0_1px_1px_rgba(16,24,40,.03)]",
          is_dashed && "border-dashed border-line-strong",
        )}
      >
        <SessionIcon size={17} />
        {label}
      </Button>
      {/* 临时模式必须显式提示「不保存」：否则用户以为只是普通新建。 */}
      {is_temp_draft ? (
        <p className="px-2 text-[10.5px] leading-4 text-[#8a6a2f]">
          临时会话不会保存，点此回到普通新会话
        </p>
      ) : null}
    </div>
  );
}

function SessionGroup({
  title,
  conversations,
  current_conversation_id,
  onNavigate,
  empty_text,
}: {
  title: string;
  conversations: ConversationSummary[];
  current_conversation_id: string | null;
  onNavigate?: () => void;
  empty_text?: string;
}) {
  // 置顶、删除、移文件夹时让行平滑让位，而不是瞬间重排。
  const [list_ref] = useAutoAnimate<HTMLDivElement>({
    duration: 180,
    easing: "ease-out",
  });

  return (
    <div>
      <div className="px-2 pb-1 text-[10.5px] font-medium tracking-wide text-[#6f747c]">
        {title}
      </div>
      <div ref={list_ref} className="flex flex-col gap-0.5">
        {conversations.length === 0 ? (
          <p className="px-2 py-1 text-[12px] text-muted">{empty_text ?? "暂无会话"}</p>
        ) : (
          conversations.map((conversation) => (
            <ConversationItem
              key={conversation.id}
              conversation={conversation}
              is_active={conversation.id === current_conversation_id}
              onNavigate={onNavigate}
            />
          ))
        )}
      </div>
    </div>
  );
}

function FolderGroup({
  folder,
  conversations,
  current_conversation_id,
  onNavigate,
  collapsed,
  on_toggle,
  on_rename,
  on_delete,
}: {
  folder: ConversationFolder;
  conversations: ConversationSummary[];
  current_conversation_id: string | null;
  onNavigate?: () => void;
  collapsed: boolean;
  on_toggle: () => void;
  on_rename: () => void;
  on_delete: () => void;
}) {
  // 文件夹里的会话同样走 FLIP：展开收起与增删都有位置过渡。
  const [list_ref] = useAutoAnimate<HTMLDivElement>({
    duration: 180,
    easing: "ease-out",
  });

  return (
    <div>
      <div className="group flex items-center gap-1 px-2 pb-1">
        <button
          type="button"
          onClick={on_toggle}
          className="flex min-w-0 flex-1 touch:min-h-11 items-center gap-1 text-[10.5px] font-medium tracking-wide text-[#6f747c]"
        >
          <ChevronRight
            size={11}
            className={cn("shrink-0 transition-transform", !collapsed && "rotate-90")}
          />
          <Folder size={11} className="shrink-0" />
          <span className="truncate">{folder.name}</span>
          <span className="shrink-0 text-muted/80">{conversations.length}</span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`文件夹操作：${folder.name}`}
              className={cn(
                "touch-target relative inline-flex size-5 shrink-0 items-center justify-center rounded text-muted",
                "hover:bg-canvas hover:text-fg focus-visible:opacity-100 group-hover:opacity-100",
                // 触控环境没有悬停：入口常显，热区由 touch-target 垫出。
                "opacity-0 touch:opacity-100",
              )}
            >
              <Ellipsis size={12} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={4}>
            <DropdownMenuItem onSelect={on_rename}>
              <Pencil size={14} />
              重命名
            </DropdownMenuItem>
            <DropdownMenuSeparator className="my-1 h-px bg-line" />
            <DropdownMenuItem tone="danger" onSelect={on_delete}>
              <Trash2 size={14} />
              删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {/* 文件夹收起时用高度过渡，会话行不会被瞬间抽走。 */}
      <Collapse open={!collapsed}>
        <div ref={list_ref} className="flex flex-col gap-0.5">
          {conversations.length === 0 ? (
            <p className="px-2 py-1 text-[12px] text-muted">暂无会话</p>
          ) : (
            conversations.map((conversation) => (
              <ConversationItem
                key={conversation.id}
                conversation={conversation}
                is_active={conversation.id === current_conversation_id}
                onNavigate={onNavigate}
              />
            ))
          )}
        </div>
      </Collapse>
    </div>
  );
}

function NavEntry({
  icon: Icon,
  label,
  to,
  onNavigate,
  small = false,
  variant = "chat",
}: {
  icon: LucideIcon;
  label: string;
  to: string;
  onNavigate?: () => void;
  small?: boolean;
  /** 设置页希望导航项与侧栏底色融合：常态不铺白底，只在 hover 时轻微提亮。 */
  variant?: SidebarVariant;
}) {
  const is_flat = variant === "settings";
  return (
    <NavLink
      to={to}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          "flex items-center gap-2 rounded-control px-2 py-1.5 transition-colors",
          small ? "min-h-8 touch:min-h-11 text-[12px]" : "min-h-9 touch:min-h-11 text-[13px]",
          isActive
            ? is_flat
              ? "bg-hover font-medium text-fg"
              : "bg-bg font-medium text-fg shadow-[0_1px_1px_rgba(16,24,40,.04)]"
            : is_flat
              ? "text-[#3f444b] hover:bg-hover hover:text-fg"
              : "text-[#3f444b] hover:bg-hover hover:text-fg",
        )
      }
    >
      <Icon size={small ? 14 : 15} />
      <span className="truncate">{label}</span>
    </NavLink>
  );
}

function RailEntry({
  icon: Icon,
  label,
  to,
  onNavigate,
  variant = "chat",
}: {
  icon: LucideIcon;
  label: string;
  to: string;
  onNavigate?: () => void;
  variant?: SidebarVariant;
}) {
  const location = useLocation();
  // 每个条目都有独立路径，直接比较全路径即可。
  // 早先对 /settings 前缀做了 startsWith 判断，导致设置页下 5 个导航项同时高亮。
  const is_active = location.pathname === to;

  return (
    <Tooltip content={label} side="right">
      <NavLink
        to={to}
        onClick={onNavigate}
        aria-label={label}
        data-active={is_active ? "true" : "false"}
        className={cn(
          "inline-flex size-11 items-center justify-center rounded-control transition-colors",
          is_active
            ? variant === "settings"
              ? "bg-hover text-fg"
              : "bg-bg text-fg shadow-[0_1px_1px_rgba(16,24,40,.04)]"
            : "text-[#3f444b] hover:bg-hover hover:text-fg",
        )}
      >
        <Icon size={16} />
      </NavLink>
    </Tooltip>
  );
}
