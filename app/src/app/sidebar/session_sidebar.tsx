import { memo, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Check,
  ChevronRight,
  Folder,
  FolderInput,
  FolderPlus,
  HatGlasses,
  ListChecks,
  MessageCirclePlus,
  Pencil,
  Trash2,
} from "lucide-react";
import type { ConversationFolder, ConversationSummary } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { useComposeDraftStore } from "@/stores/compose_draft_store";
import { useSessionStore } from "@/stores/session_store";
import {
  requestFreshNewSession,
  useChatTargetStore,
} from "@/features/home/chat_target_store";
import { Button, IconButton } from "@/ui/primitives/button";
import { Collapse } from "@/ui/primitives/collapse";
import { TextInput } from "@/ui/primitives/input";
import { Alert } from "@/ui/primitives/alert";
import { Menu, MenuContent, MenuItem, MenuSeparator } from "@/ui/primitives/menu";
import { SearchField } from "@/ui/primitives/search_field";
import { Tooltip } from "@/ui/primitives/tooltip";
import { FLIP_ITEM_ATTRIBUTE, useFlipList } from "@/ui/motion/use_flip_list";
import { ConversationItem } from "./conversation_item";
import { SidebarFormSheet } from "./sidebar_form_sheet";
import { SidebarRowMenuTrigger } from "./sidebar_row_action";
import { SIDEBAR_GUTTER_X, SIDEBAR_ROW_X } from "./sidebar_geometry";

export interface SessionSidebarProps {
  /** 点击导航项后的收尾动作（关闭抽屉/覆盖层）。 */
  on_navigate?: () => void;
  /** 是否显示顶部的品牌行与新建入口；窄屏抽屉里会话列表就是全部内容。 */
  show_header?: boolean;
}

/**
 * 会话历史列表：搜索、新建、置顶 / 文件夹 / 最近 / 临时四个分组。
 *
 * 桌面侧栏、窄屏抽屉、中屏覆盖层共用这一份内容。
 */
function SessionSidebarImpl({
  on_navigate,
  show_header = true,
}: SessionSidebarProps) {
  const is_narrow = useIsNarrow();
  const navigate = useNavigate();
  const location = useLocation();
  const conversations = useSessionStore((state) => state.conversations);
  const folders = useSessionStore((state) => state.folders);
  const query = useSessionStore((state) => state.query);
  const setQuery = useSessionStore((state) => state.setQuery);
  const refresh = useSessionStore((state) => state.refresh);
  const createFolder = useSessionStore((state) => state.createFolder);
  const renameFolder = useSessionStore((state) => state.renameFolder);
  const deleteFolder = useSessionStore((state) => state.deleteFolder);
  const removeMany = useSessionStore((state) => state.removeMany);
  const moveManyToFolder = useSessionStore((state) => state.moveManyToFolder);
  const current_conversation_id = useSessionStore(
    (state) => state.current_conversation_id,
  );
  const draft_mode = useComposeDraftStore((state) => state.draft_mode);
  const setDraftMode = useComposeDraftStore((state) => state.setDraftMode);

  const [is_create_folder_open, setCreateFolderOpen] = useState(false);
  const [new_folder_name, setNewFolderName] = useState("");
  const [renaming_folder, setRenamingFolder] = useState<ConversationFolder | null>(null);
  const [rename_folder_name, setRenameFolderName] = useState("");
  const [deleting_folder, setDeletingFolder] = useState<ConversationFolder | null>(null);
  const [collapsed_folder_ids, setCollapsedFolderIds] = useState<string[]>([]);
  const [is_selecting, setIsSelecting] = useState(false);
  const [selected_ids, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [is_batch_move_open, setBatchMoveOpen] = useState(false);
  const [is_batch_delete_open, setBatchDeleteOpen] = useState(false);
  const [is_batch_busy, setBatchBusy] = useState(false);
  const is_first_query_run = useRef(true);
  // 记录见过的会话摘要：跨搜索保留勾选时，仍能判断已选会话是否为临时会话 / 当前所在文件夹。
  const known_conversations_ref = useRef(new Map<string, ConversationSummary>());
  useEffect(() => {
    for (const conversation of conversations) {
      known_conversations_ref.current.set(conversation.id, conversation);
    }
  }, [conversations]);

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

  function conversationsOfFolder(folder_id: string): ConversationSummary[] {
    return conversations.filter(
      (conversation) => conversation.folderId === folder_id && !conversation.isTemp,
    );
  }

  function toggleFolder(folder_id: string): void {
    setCollapsedFolderIds((previous) =>
      previous.includes(folder_id)
        ? previous.filter((id) => id !== folder_id)
        : [...previous, folder_id],
    );
  }

  function exitSelectMode(): void {
    setIsSelecting(false);
    setSelectedIds(new Set());
  }

  // 手机端多选时按系统返回先退出多选，而不是直接收起整个抽屉。
  useBackDismiss(is_selecting, () => {
    if (!is_batch_busy) {
      exitSelectMode();
    }
  });

  function toggleSelect(conversation_id: string): void {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(conversation_id)) {
        next.delete(conversation_id);
      } else {
        next.add(conversation_id);
      }
      return next;
    });
  }

  function enterSelectMode(conversation_id?: string): void {
    setIsSelecting(true);
    setSelectedIds(conversation_id ? new Set([conversation_id]) : new Set());
  }

  const all_visible_selected =
    conversations.length > 0 && conversations.every((item) => selected_ids.has(item.id));

  function toggleSelectAllVisible(): void {
    setSelectedIds(all_visible_selected ? new Set() : new Set(conversations.map((item) => item.id)));
  }

  const movable_ids = Array.from(selected_ids).filter(
    (id) => !known_conversations_ref.current.get(id)?.isTemp,
  );
  const temp_selected_count = selected_ids.size - movable_ids.length;

  function isCommonFolder(folder_id: string | null): boolean {
    if (movable_ids.length === 0) {
      return false;
    }
    return movable_ids.every(
      (id) => known_conversations_ref.current.get(id)?.folderId === folder_id,
    );
  }

  async function handleBatchMove(folder_id: string | null): Promise<void> {
    if (is_batch_busy || movable_ids.length === 0) {
      return;
    }
    setBatchBusy(true);
    try {
      const result = await moveManyToFolder(movable_ids, folder_id);
      setBatchMoveOpen(false);
      useAppStore.getState().pushToast(
        result.failed === 0
          ? `已移动 ${result.succeeded} 个会话`
          : `已移动 ${result.succeeded} 个，${result.failed} 个移动失败`,
        result.failed === 0 ? "info" : "error",
      );
      exitSelectMode();
    } catch (error) {
      useAppStore.getState().pushToast(readErrorMessage(error, "批量移动会话失败"), "error");
    } finally {
      setBatchBusy(false);
    }
  }

  async function handleBatchDelete(): Promise<void> {
    if (is_batch_busy || selected_ids.size === 0) {
      return;
    }
    const ids = Array.from(selected_ids);
    const was_target = useChatTargetStore.getState().target;
    const route_match = location.pathname.match(/^\/chat\/([^/]+)$/);
    const route_conversation_id = route_match ? decodeURIComponent(route_match[1]) : null;
    setBatchBusy(true);
    try {
      const result = await removeMany(ids);
      setBatchDeleteOpen(false);
      const removed_target =
        was_target.type === "conversation" && ids.includes(was_target.id);
      if (removed_target) {
        requestFreshNewSession();
      }
      if (
        (route_conversation_id && ids.includes(route_conversation_id)) ||
        (location.pathname === "/chat" && removed_target)
      ) {
        navigate("/chat");
      }
      useAppStore.getState().pushToast(
        result.failed === 0
          ? `已删除 ${result.succeeded} 个会话`
          : `已删除 ${result.succeeded} 个，${result.failed} 个删除失败`,
        result.failed === 0 ? "info" : "error",
      );
      exitSelectMode();
    } catch (error) {
      useAppStore.getState().pushToast(readErrorMessage(error, "批量删除会话失败"), "error");
    } finally {
      setBatchBusy(false);
    }
  }

  /**
   * 是否已在新会话草稿页。
   *
   * 必须是精确的 `/chat`，不能是 `startsWith("/chat")`：后者会把 `/chat/:id`
   * （正在看某个会话）也算成草稿页，于是「新建会话」被当成「切换临时模式」处理，
   * 用户点下去既不跳转也不清会话——这正是之前那个「点了没反应」的 bug。
   */
  const is_draft_page = location.pathname === "/chat";

  /**
   * 新建会话：一律回到空白草稿页，并保留当前选中的输入模式。
   *
   * 用户先点亮「临时会话」再点「新建会话」时，期望新建的是临时会话；
   * 不能在这里把 `draft_mode` 重置回普通。`requestFreshNewSession` 内部
   * 会清掉 localStorage 草稿文本并 `chatStore.clear()` 清空当前会话视图。
   */
  function handleNewSession(): void {
    requestFreshNewSession({ preserveDraftMode: true });
    on_navigate?.();
    navigate("/chat");
  }

  /**
   * 切换普通/临时会话模式。
   * 开启临时模式时同步切到一份全新的空白草稿（`new_session_requested` 置位），
   * 避免在 `/chat` 正显示着某个会话时开启临时模式，结果下一句发进了旧会话。
   */
  function toggleTempMode(): void {
    const next = draft_mode === "normal" ? "temp" : "normal";
    setDraftMode(next);
    if (next === "temp") {
      requestFreshNewSession({ preserveDraftMode: true });
    }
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
    const name = rename_folder_name.trim();
    if (!renaming_folder || !name || name === renaming_folder.name) {
      setRenamingFolder(null);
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

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      <div className={cn("flex shrink-0 flex-col gap-2 pb-2 pt-3", SIDEBAR_GUTTER_X)}>
        {show_header ? (
          <>
            <div className="flex items-center gap-1.5">
              <Button
                variant="tonal"
                className="min-w-0 flex-1 justify-start gap-2"
                onClick={handleNewSession}
              >
                <MessageCirclePlus size={14} />
                新建会话
              </Button>
              {/*
               * 临时会话是「新建什么」的一个变体，不是另一个动作：
               * 它只在草稿页上有意义，收成主按钮右侧的单图标钮，
               * 用「帽子眼镜」图标表示不保存的临时模式，悬停弹出文字提示。
               */}
              {is_draft_page ? (
                <Tooltip label="临时会话" align="end">
                  <IconButton
                    label="临时会话"
                    title={undefined}
                    size="md"
                    aria-pressed={draft_mode === "temp"}
                    onClick={toggleTempMode}
                    className={cn(
                      draft_mode === "temp" &&
                        "bg-accent-soft text-accent hover:bg-accent/15 hover:text-accent",
                    )}
                  >
                    <HatGlasses size={16} aria-hidden="true" />
                  </IconButton>
                </Tooltip>
              ) : null}
            </div>
          </>
        ) : null}
        <SearchField
          value={query}
          onChange={setQuery}
          aria_label="搜索会话"
          placeholder="搜索会话"
        />
        <div className={cn("flex items-center justify-between gap-2", SIDEBAR_ROW_X)}>
          <span className="text-[11.5px] font-medium text-muted tabular-nums">
            {is_selecting ? `已选 ${selected_ids.size} 项` : "会话历史"}
          </span>
          {is_selecting ? (
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[12px] touch:min-h-9"
                disabled={conversations.length === 0 || is_batch_busy}
                onClick={toggleSelectAllVisible}
              >
                {all_visible_selected ? "取消全选" : "全选"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[12px] touch:min-h-9"
                disabled={is_batch_busy}
                onClick={exitSelectMode}
              >
                取消
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-1">
              <IconButton
                label="多选会话"
                size="xs"
                onClick={() => enterSelectMode()}
              >
                <ListChecks size={15} />
              </IconButton>
              <IconButton
                label="新建文件夹"
                size="xs"
                onClick={() => {
                  setNewFolderName("");
                  setCreateFolderOpen(true);
                }}
              >
                <FolderPlus size={15} />
              </IconButton>
            </div>
          )}
        </div>
      </div>

      <div className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3", SIDEBAR_GUTTER_X)}>
        {is_searching ? (
          <SessionGroup
            title="搜索结果"
            conversations={conversations}
            empty_text="没有匹配的会话"
            current_conversation_id={current_conversation_id}
            on_navigate={on_navigate}
            is_selecting={is_selecting}
            selected_ids={selected_ids}
            on_toggle_select={toggleSelect}
            on_enter_select={(id) => enterSelectMode(id)}
          />
        ) : (
          <>
            <SessionGroup
              title="置顶"
              conversations={pinned}
              current_conversation_id={current_conversation_id}
              on_navigate={on_navigate}
              is_selecting={is_selecting}
              selected_ids={selected_ids}
              on_toggle_select={toggleSelect}
              on_enter_select={(id) => enterSelectMode(id)}
            />
            {folders.map((folder) => (
              <FolderGroup
                key={folder.id}
                folder={folder}
                conversations={conversationsOfFolder(folder.id)}
                is_collapsed={collapsed_folder_ids.includes(folder.id)}
                on_toggle={() => toggleFolder(folder.id)}
                on_rename={() => {
                  setRenameFolderName(folder.name);
                  setRenamingFolder(folder);
                }}
                on_delete={() => setDeletingFolder(folder)}
                current_conversation_id={current_conversation_id}
                on_navigate={on_navigate}
                is_selecting={is_selecting}
                selected_ids={selected_ids}
                on_toggle_select={toggleSelect}
                on_enter_select={(id) => enterSelectMode(id)}
              />
            ))}
            <SessionGroup
              title="最近"
              conversations={recent}
              empty_text="暂无会话"
              current_conversation_id={current_conversation_id}
              on_navigate={on_navigate}
              is_selecting={is_selecting}
              selected_ids={selected_ids}
              on_toggle_select={toggleSelect}
              on_enter_select={(id) => enterSelectMode(id)}
            />
            <SessionGroup
              title="临时会话"
              conversations={temp}
              current_conversation_id={current_conversation_id}
              on_navigate={on_navigate}
              is_selecting={is_selecting}
              selected_ids={selected_ids}
              on_toggle_select={toggleSelect}
              on_enter_select={(id) => enterSelectMode(id)}
            />
          </>
        )}
      </div>

      {is_selecting ? (
        <div
          className={cn(
            "flex shrink-0 items-center gap-2 border-t border-line/70 bg-surface pt-2 pb-2",
            SIDEBAR_GUTTER_X,
          )}
        >
          <Button
            variant="secondary"
            size="sm"
            className="min-w-0 flex-1 gap-1.5 px-2.5"
            disabled={movable_ids.length === 0 || is_batch_busy}
            title={movable_ids.length === 0 ? "临时会话不支持归类" : undefined}
            onClick={() => setBatchMoveOpen(true)}
          >
            <FolderInput size={15} />
            移动到文件夹
          </Button>
          <Button
            variant="danger"
            size="sm"
            className="shrink-0 gap-1.5 px-3"
            disabled={selected_ids.size === 0 || is_batch_busy}
            onClick={() => setBatchDeleteOpen(true)}
          >
            <Trash2 size={15} />
            {is_batch_busy ? "处理中…" : `删除${selected_ids.size > 0 ? ` (${selected_ids.size})` : ""}`}
          </Button>
        </div>
      ) : null}

      <SidebarFormSheet
        open={is_create_folder_open}
        onOpenChange={setCreateFolderOpen}
        title="新建文件夹"
        description="用文件夹归类会话；文件夹为单层结构。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateFolderOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!new_folder_name.trim()}
              onClick={() => void handleCreateFolder()}
            >
              创建
            </Button>
          </>
        }
      >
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
      </SidebarFormSheet>

      <SidebarFormSheet
        open={renaming_folder !== null}
        onOpenChange={(open) => !open && setRenamingFolder(null)}
        title="重命名文件夹"
        description="修改后立即生效。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenamingFolder(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!rename_folder_name.trim()}
              onClick={() => void handleRenameFolder()}
            >
              保存
            </Button>
          </>
        }
      >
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
      </SidebarFormSheet>

      <Alert
        open={deleting_folder !== null}
        onOpenChange={(open) => !open && setDeletingFolder(null)}
        title="删除文件夹"
        description={`「${deleting_folder?.name ?? ""}」内的会话会移到「最近」，不会被删除。`}
        actions={[
          { label: "取消", variant: "cancel", onClick: () => setDeletingFolder(null) },
          { label: "删除", variant: "destructive", onClick: () => void handleDeleteFolder() },
        ]}
      />

      <SidebarFormSheet
        open={is_batch_move_open}
        onOpenChange={(open) => {
          if (!is_batch_busy) {
            setBatchMoveOpen(open);
          }
        }}
        title="移动到文件夹"
        description={
          movable_ids.length === 0
            ? "临时会话不支持归类，所选会话均为临时会话。"
            : temp_selected_count > 0
              ? `实际移动 ${movable_ids.length} 个会话；${temp_selected_count} 个临时会话不支持归类，将自动跳过。选择「不归类」可移回「最近」。`
              : `将选中的 ${movable_ids.length} 个会话归类。选择「不归类」可移回「最近」。`
        }
        footer={
          <Button variant="ghost" disabled={is_batch_busy} onClick={() => setBatchMoveOpen(false)}>
            取消
          </Button>
        }
      >
        <div className="flex flex-col gap-1">
          <button
            type="button"
            disabled={is_batch_busy || movable_ids.length === 0}
            onClick={() => void handleBatchMove(null)}
            className={cn(
              "flex touch:min-h-11 items-center gap-2 rounded-control px-2.5 py-2 text-left text-[14px] text-fg transition-colors hover:bg-hover disabled:opacity-50",
              isCommonFolder(null) && "bg-accent-soft font-medium text-accent hover:bg-accent-soft",
            )}
          >
            <Folder size={15} className="text-muted" />
            <span className="flex-1">不归类</span>
            {isCommonFolder(null) ? <Check size={15} className="text-accent" /> : null}
          </button>
          {folders.map((folder) => (
            <button
              key={folder.id}
              type="button"
              disabled={is_batch_busy || movable_ids.length === 0}
              onClick={() => void handleBatchMove(folder.id)}
              className={cn(
                "flex touch:min-h-11 items-center gap-2 rounded-control px-2.5 py-2 text-left text-[14px] text-fg transition-colors hover:bg-hover disabled:opacity-50",
                isCommonFolder(folder.id) &&
                  "bg-accent-soft font-medium text-accent hover:bg-accent-soft",
              )}
            >
              <Folder size={15} className="text-muted" />
              <span className="min-w-0 flex-1 truncate">{folder.name}</span>
              {isCommonFolder(folder.id) ? (
                <Check size={15} className="text-accent" />
              ) : null}
            </button>
          ))}
          {folders.length === 0 ? (
            <p className="px-2.5 py-2 text-[13px] text-muted">还没有文件夹，可在侧栏新建。</p>
          ) : null}
        </div>
      </SidebarFormSheet>

      <Alert
        open={is_batch_delete_open}
        onOpenChange={(open) => {
          if (!is_batch_busy) {
            setBatchDeleteOpen(open);
          }
        }}
        title="删除选中的会话"
        description={`确定删除选中的 ${selected_ids.size} 个会话吗？${
          temp_selected_count > 0 ? `其中包含 ${temp_selected_count} 个临时会话。` : ""
        }会话及其全部消息将被删除，无法恢复。`}
        actions={[
          {
            label: "取消",
            variant: "cancel",
            disabled: is_batch_busy,
            onClick: () => setBatchDeleteOpen(false),
          },
          {
            label: is_batch_busy ? "删除中…" : "删除",
            variant: "destructive",
            disabled: is_batch_busy,
            onClick: () => void handleBatchDelete(),
          },
        ]}
      />
    </div>
  );
}

/**
 * 会话列表内容。
 *
 * 用 memo 包住：抽屉开合会让外壳重渲染，列表本身不必跟着重跑——
 * 它挂着一整棵会话行，重渲染一次就是几十次订阅求值。
 */
export const SessionSidebar = memo(SessionSidebarImpl);

interface SelectionGroupProps {
  is_selecting: boolean;
  selected_ids: Set<string>;
  on_toggle_select: (conversation_id: string) => void;
  on_enter_select: (conversation_id: string) => void;
}

function SessionGroup({
  title,
  conversations,
  empty_text,
  current_conversation_id,
  on_navigate,
  is_selecting,
  selected_ids,
  on_toggle_select,
  on_enter_select,
}: {
  title: string;
  conversations: ConversationSummary[];
  empty_text?: string;
  current_conversation_id: string | null;
  on_navigate?: () => void;
} & SelectionGroupProps) {
  const list_ref = useFlipList<HTMLDivElement>([conversations]);
  if (conversations.length === 0 && !empty_text) {
    return null;
  }
  return (
    <div className="mb-2">
      <p className={cn("pb-1 text-[11.5px] font-medium text-muted", SIDEBAR_ROW_X)}>{title}</p>
      <div ref={list_ref} className="flex flex-col gap-0.5">
        {conversations.length === 0 ? (
          <p className={cn("py-2 text-[12.5px] text-muted", SIDEBAR_ROW_X)}>{empty_text}</p>
        ) : (
          conversations.map((conversation) => (
            <div key={conversation.id} {...{ [FLIP_ITEM_ATTRIBUTE]: conversation.id }}>
              <ConversationItem
                conversation={conversation}
                is_active={conversation.id === current_conversation_id}
                on_navigate={on_navigate}
                is_selecting={is_selecting}
                is_selected={selected_ids.has(conversation.id)}
                on_toggle_select={on_toggle_select}
                on_enter_select={on_enter_select}
              />
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function FolderGroup({
  folder,
  conversations,
  is_collapsed,
  on_toggle,
  on_rename,
  on_delete,
  current_conversation_id,
  on_navigate,
  is_selecting,
  selected_ids,
  on_toggle_select,
  on_enter_select,
}: {
  folder: ConversationFolder;
  conversations: ConversationSummary[];
  is_collapsed: boolean;
  on_toggle: () => void;
  on_rename: () => void;
  on_delete: () => void;
  current_conversation_id: string | null;
  on_navigate?: () => void;
} & SelectionGroupProps) {
  const list_ref = useFlipList<HTMLDivElement>([conversations]);
  return (
    <div className="mb-2">
      <div className="group relative flex items-center gap-1">
        <button
          type="button"
          aria-expanded={!is_collapsed}
          onClick={on_toggle}
          className={cn(
            "flex min-w-0 flex-1 touch:min-h-11 items-center gap-1.5 rounded-control py-1 text-left text-[11.5px] font-medium text-muted transition-colors hover:text-fg",
            SIDEBAR_ROW_X,
          )}
        >
          <ChevronRight
            size={13}
            className={cn(
              "shrink-0 transition-transform duration-[var(--duration-smooth)] ease-[var(--ease-out)] motion-reduce:transition-none",
              !is_collapsed && "rotate-90",
            )}
          />
          <Folder size={13} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{folder.name}</span>
          {/*
           * 计数占住行尾 28px 槽、贴内容右缘；悬停时渐隐，把同一槽位让给「…」。
           * 两者叠在同一位置，不再用不可见按钮把计数推左 28px。
           */}
          <span
            className={cn(
              "min-w-7 shrink-0 text-right tabular-nums transition-opacity duration-[var(--duration-instant)]",
              "md:fine:group-hover:opacity-0 md:fine:group-focus-within:opacity-0",
            )}
          >
            {conversations.length}
          </span>
        </button>
        {!is_selecting ? (
        <Menu>
          <SidebarRowMenuTrigger
            label={`文件夹操作：${folder.name}`}
            onPointerDown={(event) => event.stopPropagation()}
            className={cn(
              "absolute right-2.5 top-1/2 -translate-y-1/2 transition-opacity",
              "opacity-0 focus-visible:opacity-100 group-hover:opacity-100",
              // 触控 / 窄屏没有悬停：入口常显并回到行内流式占位，不叠在计数上。
              "touch:static touch:right-auto touch:top-auto touch:translate-y-0 touch:mr-2.5 touch:opacity-100",
            )}
          />
          <MenuContent align="end">
            <MenuItem onSelect={on_rename}>
              <Pencil size={15} />
              重命名
            </MenuItem>
            <MenuSeparator />
            <MenuItem tone="danger" onSelect={on_delete}>
              <Trash2 size={15} />
              删除
            </MenuItem>
          </MenuContent>
        </Menu>
        ) : null}
      </div>
      <Collapse open={!is_collapsed}>
        <div ref={list_ref} className="flex flex-col gap-0.5">
          {conversations.map((conversation) => (
            <div key={conversation.id} {...{ [FLIP_ITEM_ATTRIBUTE]: conversation.id }}>
              <ConversationItem
                conversation={conversation}
                is_active={conversation.id === current_conversation_id}
                on_navigate={on_navigate}
                is_selecting={is_selecting}
                is_selected={selected_ids.has(conversation.id)}
                on_toggle_select={on_toggle_select}
                on_enter_select={on_enter_select}
              />
            </div>
          ))}
        </div>
      </Collapse>
    </div>
  );
}
