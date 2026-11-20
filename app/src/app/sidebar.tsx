import { useEffect, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import type { LucideIcon } from "lucide-react";
import {
  Brain,
  CalendarDays,
  ChevronRight,
  Cpu,
  Info,
  MessageCircleDashed,
  MessageCirclePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  RefreshCw,
  Search,
  Settings,
  UserRound,
} from "lucide-react";
import type { ConversationSummary } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { IconButton } from "@/shared/ui/icon_button";
import { ScrollArea } from "@/shared/ui/scroll_area";
import { Tooltip } from "@/shared/ui/tooltip";
import { ConversationItem } from "@/features/sessions/conversation_item";
import { useComposeDraftStore } from "@/stores/compose_draft_store";
import { useSessionStore } from "@/stores/session_store";

interface SettingsEntry {
  to: string;
  label: string;
  icon: LucideIcon;
}

const SETTINGS_ENTRIES: SettingsEntry[] = [
  { to: "/settings/model", label: "模型", icon: Cpu },
  { to: "/settings/persona", label: "人格", icon: UserRound },
  { to: "/settings/mcp", label: "MCP", icon: Plug },
  { to: "/settings/sync", label: "同步", icon: RefreshCw },
  { to: "/settings/about", label: "关于", icon: Info },
];

export interface SidebarProps {
  collapsed: boolean;
  /** 宽屏折叠/展开。 */
  onToggleCollapse?: () => void;
  /** 中等宽度下展开覆盖层。 */
  onExpand?: () => void;
  /** 点击导航项后的收尾动作（关闭抽屉/覆盖层）。 */
  onNavigate?: () => void;
}

/** 侧边栏：品牌、新建、搜索、导航、会话分组与底部设置。 */
export function Sidebar({ collapsed, onToggleCollapse, onExpand, onNavigate }: SidebarProps) {
  const conversations = useSessionStore((state) => state.conversations);
  const query = useSessionStore((state) => state.query);
  const setQuery = useSessionStore((state) => state.setQuery);
  const refresh = useSessionStore((state) => state.refresh);
  const current_conversation_id = useSessionStore(
    (state) => state.current_conversation_id,
  );
  const [is_settings_expanded, setSettingsExpanded] = useState(false);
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
    (conversation) => !conversation.isPinned && !conversation.isTemp,
  );
  const temp = conversations.filter((conversation) => conversation.isTemp);

  const expand_toggle = collapsed ? (onExpand ?? onToggleCollapse) : onToggleCollapse;
  const is_settings_active = location.pathname.startsWith("/settings");

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar">
      <div
        className={cn(
          "flex items-center gap-2 pb-1 pt-2.5",
          collapsed ? "flex-col px-2" : "px-4",
        )}
      >
        <div className={cn("flex items-center gap-2", !collapsed && "min-w-0 flex-1")}>
          <span
            className={cn(
              "flex shrink-0 items-center justify-center rounded-[8px] bg-accent font-semibold tracking-tight text-white",
              collapsed ? "size-9 text-[11px]" : "size-7 text-[11px]",
            )}
          >
            AI
          </span>
          {collapsed ? null : (
            <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-fg">
              AI-Bulter
            </span>
          )}
        </div>
        {expand_toggle ? (
          <Tooltip
            content={collapsed ? "展开侧边栏" : "收起侧边栏"}
            side={collapsed ? "right" : "bottom"}
          >
            <IconButton
              label={collapsed ? "展开侧边栏" : "收起侧边栏"}
              size={collapsed ? "md" : "sm"}
              onClick={expand_toggle}
            >
              {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={15} />}
            </IconButton>
          </Tooltip>
        ) : null}
      </div>

      {collapsed ? (
        <div className="flex flex-col items-center gap-1 px-2 pt-1">
          <NewSessionButton collapsed onNavigate={onNavigate} />
          <div className="my-1 h-px w-6 bg-line" />
          <RailEntry icon={Brain} label="记忆" to="/memory" onNavigate={onNavigate} />
          <RailEntry
            icon={CalendarDays}
            label="日程"
            to="/schedule"
            onNavigate={onNavigate}
          />
        </div>
      ) : (
        <div className="px-2 pt-1">
          <NewSessionButton onNavigate={onNavigate} />
          <div className="relative mt-1.5">
            <Search
              size={13}
              className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted"
            />
            <input
              value={query}
              placeholder="搜索会话"
              aria-label="搜索会话"
              className={cn(
                "h-8 w-full rounded-control border border-transparent bg-transparent pl-8 pr-2 text-[12.5px] text-fg",
                "placeholder:text-muted hover:bg-white/60",
                "focus:border-line focus:bg-bg focus:outline-none",
              )}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
            />
          </div>

          <div className="mt-2 flex flex-col gap-0.5">
            <NavEntry icon={Brain} label="记忆" to="/memory" onNavigate={onNavigate} />
            <NavEntry
              icon={CalendarDays}
              label="日程"
              to="/schedule"
              onNavigate={onNavigate}
            />
          </div>
        </div>
      )}

      {collapsed ? (
        <div className="flex-1" />
      ) : (
        <>
          <div className="mx-3 mt-2 h-px bg-line/80" />
          <ScrollArea className="mt-1 min-h-0 flex-1">
            <div className="flex flex-col gap-4 px-2 pb-3 pt-1">
              {pinned.length > 0 ? (
                <SessionGroup
                  title="置顶"
                  conversations={pinned}
                  current_conversation_id={current_conversation_id}
                  onNavigate={onNavigate}
                />
              ) : null}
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
            </div>
          </ScrollArea>
        </>
      )}

      <div
        className={cn(
          "border-t border-line/80",
          collapsed ? "flex flex-col items-center gap-1 p-2" : "p-2",
        )}
      >
        {collapsed ? (
          <RailEntry
            icon={Settings}
            label="设置"
            to="/settings/model"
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
                  navigate("/settings/model");
                }}
                className={cn(
                  "flex min-h-8 flex-1 items-center gap-2 rounded-control px-2 py-1.5 text-[13px] transition-colors",
                  is_settings_active
                    ? "font-medium text-fg"
                    : "text-[#3f444b] hover:bg-white/70 hover:text-fg",
                )}
              >
                <Settings size={15} />
                <span className="flex-1 text-left">设置</span>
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
            {is_settings_expanded ? (
              <div className="mb-1 mt-0.5 flex flex-col gap-0.5 pl-2">
                {SETTINGS_ENTRIES.map((entry) => (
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
            ) : null}
          </>
        )}
      </div>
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
  const label = is_new_session_page && !is_temp_draft ? "临时会话" : "新建会话";
  const is_dashed = label === "临时会话";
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
  return (
    <div>
      <div className="px-2 pb-1 text-[10.5px] font-medium tracking-wide text-[#6f747c]">
        {title}
      </div>
      <div className="flex flex-col gap-0.5">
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

function NavEntry({
  icon: Icon,
  label,
  to,
  onNavigate,
  small = false,
}: {
  icon: LucideIcon;
  label: string;
  to: string;
  onNavigate?: () => void;
  small?: boolean;
}) {
  return (
    <NavLink
      to={to}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          "flex items-center gap-2 rounded-control px-2 py-1.5 transition-colors",
          small ? "min-h-8 text-[12px]" : "min-h-9 text-[13px]",
          isActive
            ? "bg-bg font-medium text-fg shadow-[0_1px_1px_rgba(16,24,40,.04)]"
            : "text-[#3f444b] hover:bg-white/70 hover:text-fg",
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
}: {
  icon: LucideIcon;
  label: string;
  to: string;
  onNavigate?: () => void;
}) {
  const location = useLocation();
  const is_active = to.startsWith("/settings")
    ? location.pathname.startsWith("/settings")
    : location.pathname === to;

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
            ? "bg-bg text-fg shadow-[0_1px_1px_rgba(16,24,40,.04)]"
            : "text-[#3f444b] hover:bg-white/70 hover:text-fg",
        )}
      >
        <Icon size={16} />
      </NavLink>
    </Tooltip>
  );
}
