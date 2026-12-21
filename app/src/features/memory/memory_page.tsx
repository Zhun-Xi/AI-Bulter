import { useCallback, useEffect, useRef, useState } from "react";
import { Brain, Plus, Search } from "lucide-react";
import type {
  MemoryCategory,
  MemoryEmbeddingStatus,
  MemoryEvidencePolicy,
  MemoryEvidenceUsage,
  MemoryRecord,
  MemorySettings,
  MemoryStats,
} from "@/types/domain";
import {
  createMemory,
  deleteMemory,
  getMemoryEmbeddingStatus,
  getMemoryEvidenceUsage,
  getMemorySettings,
  getMemoryStats,
  listMemories,
  loadMemoryEmbedding,
  listPendingEvidenceCleanups,
  saveMemorySettings,
  searchMemories,
  setMemoryStatus,
  updateMemory,
  type CreateMemoryResult,
} from "@/api/memory_api";
import { useAppStore } from "@/stores/app_store";
import { Button, CircleButton } from "@/ui/primitives/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { EmptyState } from "@/ui/primitives/feedback";
import { MobileTopBar } from "@/app/shell/mobile_shell";
import { FLIP_ITEM_ATTRIBUTE, useFlipList } from "@/ui/motion/use_flip_list";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import {
  EVIDENCE_CLEANUP_CHANGED_EVENT,
  EVIDENCE_CLEANUP_REFRESH_EVENT,
  requestEvidenceCleanupRefresh,
} from "./evidence_cleanup_dialog";
import {
  DEFAULT_MEMORY_FILTERS,
  hasActiveMemoryFilter,
  MemoryFilterBar,
  type MemoryFilters,
} from "./memory_filters";
import { MemorySettingsPanel } from "./memory_settings_panel";
import { MemoryDetailDialog } from "./memory_detail_dialog";
import { MemoryEditorDialog, MemoryRow } from "./memory_editor_dialog";
import { importMemoryModelFromFile, readMemoryServerEnabled } from "./import_memory_model";

const SEARCH_LIMIT = 50;
const LIST_PAGE_SIZE = 50;
const SETTINGS_EXPANDED_STORAGE_KEY = "ai-bulter:memory-settings-expanded";

function readSettingsExpandedPreference(): boolean {
  try {
    const stored = window.localStorage.getItem(SETTINGS_EXPANDED_STORAGE_KEY);
    if (stored === "expanded") {
      return true;
    }
    if (stored === "collapsed") {
      return false;
    }
  } catch {
    // localStorage 不可用时退回默认值。
  }
  return false;
}

function writeSettingsExpandedPreference(expanded: boolean): void {
  try {
    window.localStorage.setItem(
      SETTINGS_EXPANDED_STORAGE_KEY,
      expanded ? "expanded" : "collapsed",
    );
  } catch {
    // 忽略隐私模式下的写入失败。
  }
}

/**
 * 记忆页：筛选、列表、设置面板与四个弹窗。
 *
 * 拆成 `memory_filters` / `memory_settings_panel` / `memory_detail_dialog` /
 * `memory_editor_dialog` 四个文件；本页只负责数据编排。
 */
export function MemoryPage() {
  const is_narrow = useIsNarrow();
  const pushToast = useAppStore((state) => state.pushToast);

  const [filters, setFilters] = useState<MemoryFilters>(DEFAULT_MEMORY_FILTERS);
  const [records, setRecords] = useState<MemoryRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [is_list_loading, setListLoading] = useState(false);
  const [is_loading_more, setLoadingMore] = useState(false);
  const [list_error, setListError] = useState<string | null>(null);
  const [is_search_fallback, setSearchFallback] = useState(false);

  const [stats, setStats] = useState<MemoryStats | null>(null);
  const [embedding, setEmbedding] = useState<MemoryEmbeddingStatus | null>(null);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [evidence_usage, setEvidenceUsage] = useState<MemoryEvidenceUsage | null>(null);
  const [pending_count, setPendingCount] = useState(0);
  const [is_memory_enabled, setMemoryEnabled] = useState(false);
  const [is_loading_embedding, setLoadingEmbedding] = useState(false);
  const [is_settings_expanded, setSettingsExpanded] = useState(readSettingsExpandedPreference);
  /** 自动展开前的用户偏好：下载完成或失败后要还原。 */
  const auto_expanded_ref = useRef(false);
  const restore_expanded_ref = useRef<boolean | null>(null);

  const [detail_id, setDetailId] = useState<string | null>(null);
  const [editing, setEditing] = useState<MemoryRecord | null>(null);
  const [is_editor_open, setEditorOpen] = useState(false);
  const [deleting, setDeleting] = useState<MemoryRecord | null>(null);
  const [is_saving, setSaving] = useState(false);
  const [is_status_saving, setStatusSaving] = useState(false);
  const [is_deleting, setIsDeleting] = useState(false);

  const is_searching = filters.query.trim().length > 0;
  const list_ref = useFlipList<HTMLDivElement>([records]);

  const refreshList = useCallback(async (next: MemoryFilters): Promise<void> => {
    setListLoading(true);
    setListError(null);
    setSearchFallback(false);
    try {
      const keyword = next.query.trim();
      if (keyword) {
        const result = await searchMemories({
          query: keyword,
          category: next.category === "all" ? null : next.category,
          source: next.source === "all" ? null : next.source,
          status: next.status === "all" ? null : next.status,
          limit: SEARCH_LIMIT,
        });
        setRecords(result.items.map((hit) => hit.memory));
        setTotal(result.total);
        return;
      }
      const result = await listMemories({
        category: next.category === "all" ? null : next.category,
        source: next.source === "all" ? null : next.source,
        status: next.status === "all" ? null : next.status,
        timeRange: next.time_range,
        limit: LIST_PAGE_SIZE,
        offset: 0,
      });
      setRecords(result.items);
      setTotal(result.total);
    } catch (error) {
      // 语义搜索需要向量模型；未就绪时降级为关键词搜索。
      if (next.query.trim()) {
        try {
          const result = await listMemories({
            query: next.query,
            category: next.category === "all" ? null : next.category,
            source: next.source === "all" ? null : next.source,
            status: next.status === "all" ? null : next.status,
            timeRange: next.time_range,
            limit: SEARCH_LIMIT,
            offset: 0,
          });
          setRecords(result.items);
          setTotal(result.total);
          setSearchFallback(true);
          return;
        } catch {
          // 降级也失败：按原始错误提示。
        }
      }
      setListError(error instanceof Error ? error.message : "加载记忆失败");
    } finally {
      setListLoading(false);
    }
  }, []);

  // 关键词输入防抖 300ms，避免每个按键都打一次检索。
  useEffect(() => {
    const timer = window.setTimeout(() => void refreshList(filters), 300);
    return () => window.clearTimeout(timer);
  }, [filters, refreshList]);

  const refreshSideData = useCallback(async (): Promise<void> => {
    const [next_stats, next_usage, pending, enabled] = await Promise.all([
      getMemoryStats().catch(() => null),
      getMemoryEvidenceUsage().catch(() => null),
      listPendingEvidenceCleanups().catch(() => []),
      readMemoryServerEnabled(),
    ]);
    if (next_stats) {
      setStats(next_stats);
    }
    if (next_usage) {
      setEvidenceUsage(next_usage);
    }
    setPendingCount(pending.length);
    setMemoryEnabled(enabled);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        setSettings(await getMemorySettings());
      } catch {
        pushToast("读取记忆设置失败", "error");
      }
    })();
    void refreshSideData();

    function handleRefresh(): void {
      void refreshSideData();
    }
    window.addEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
    window.addEventListener(EVIDENCE_CLEANUP_CHANGED_EVENT, handleRefresh);
    return () => {
      window.removeEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
      window.removeEventListener(EVIDENCE_CLEANUP_CHANGED_EVENT, handleRefresh);
    };
  }, [refreshSideData, pushToast]);

  // 向量模型状态：加载中时每秒轮询；就绪或失败后停。
  useEffect(() => {
    let is_cancelled = false;
    async function read(): Promise<void> {
      try {
        const status = await getMemoryEmbeddingStatus();
        if (!is_cancelled) {
          setEmbedding(status);
        }
      } catch {
        // 查询失败保留上一次结果。
      }
    }
    void read();
    const timer = window.setInterval(() => void read(), 1000);
    return () => {
      is_cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  // 下载中自动展开一次设置区；结束后还原用户偏好（自动展开不写 localStorage）。
  useEffect(() => {
    if (!embedding) {
      return;
    }
    // 只有真在下载文件才自动展开：启动预热也在 loading 态，
    // 那是后台读盘，不该把用户的设置区强行拉出来。
    if (
      embedding.state === "loading" &&
      embedding.phase === "downloading" &&
      !is_settings_expanded
    ) {
      auto_expanded_ref.current = true;
      restore_expanded_ref.current = is_settings_expanded;
      setSettingsExpanded(true);
      return;
    }
    if (embedding.state === "failed" && !is_settings_expanded && !auto_expanded_ref.current) {
      auto_expanded_ref.current = true;
      restore_expanded_ref.current = is_settings_expanded;
      setSettingsExpanded(true);
      return;
    }
    if (
      (embedding.state === "ready" || embedding.state === "notLoaded") &&
      auto_expanded_ref.current
    ) {
      auto_expanded_ref.current = false;
      if (restore_expanded_ref.current !== null) {
        setSettingsExpanded(restore_expanded_ref.current);
        restore_expanded_ref.current = null;
      }
    }
  }, [embedding, is_settings_expanded]);

  function toggleSettings(): void {
    setSettingsExpanded((previous) => {
      const next = !previous;
      writeSettingsExpandedPreference(next);
      auto_expanded_ref.current = false;
      restore_expanded_ref.current = null;
      return next;
    });
  }

  async function handleLoadEmbedding(): Promise<void> {
    setLoadingEmbedding(true);
    try {
      setEmbedding(await loadMemoryEmbedding());
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "加载向量模型失败", "error");
    } finally {
      setLoadingEmbedding(false);
    }
  }

  async function handleImport(kind: "zip" | "folder"): Promise<void> {
    try {
      await importMemoryModelFromFile(kind);
      setEmbedding(await getMemoryEmbeddingStatus());
      setMemoryEnabled(await readMemoryServerEnabled());
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "导入失败", "error");
    }
  }

  async function handleToggleAutoRecall(enabled: boolean): Promise<void> {
    const previous = settings;
    setSettings({
      autoRecallEnabled: enabled,
      evidencePolicy: settings?.evidencePolicy ?? "ai",
    });
    try {
      setSettings(await saveMemorySettings({ autoRecallEnabled: enabled }));
      pushToast(enabled ? "已开启自动召回" : "已关闭自动召回");
    } catch (error) {
      setSettings(previous);
      pushToast(error instanceof Error ? error.message : "保存设置失败", "error");
    }
  }

  async function handleChangeEvidencePolicy(policy: MemoryEvidencePolicy): Promise<void> {
    const previous = settings;
    setSettings({ autoRecallEnabled: settings?.autoRecallEnabled ?? true, evidencePolicy: policy });
    try {
      setSettings(await saveMemorySettings({ evidencePolicy: policy }));
      const label = policy === "all" ? "全部保存" : policy === "none" ? "全部不保存" : "交给 AI 判断";
      pushToast(`原始依据已改为「${label}」`);
    } catch (error) {
      setSettings(previous);
      pushToast(error instanceof Error ? error.message : "保存设置失败", "error");
    }
  }

  async function handleLoadMore(): Promise<void> {
    if (is_loading_more) {
      return;
    }
    setLoadingMore(true);
    try {
      const result = await listMemories({
        category: filters.category === "all" ? null : filters.category,
        source: filters.source === "all" ? null : filters.source,
        status: filters.status === "all" ? null : filters.status,
        timeRange: filters.time_range,
        limit: LIST_PAGE_SIZE,
        offset: records.length,
      });
      setRecords((previous) => [...previous, ...result.items]);
      setTotal(result.total);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "加载更多失败", "error");
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleCreate(
    content: string,
    category: MemoryCategory,
  ): Promise<CreateMemoryResult | null> {
    setSaving(true);
    try {
      const result = await createMemory(content, category);
      await Promise.all([refreshList(filters), refreshSideData()]);
      if (result.created) {
        pushToast("已新建记忆");
      }
      return result;
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "新建记忆失败", "error");
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdate(
    memory_id: string,
    content: string,
    category: MemoryCategory,
  ): Promise<boolean> {
    setSaving(true);
    try {
      await updateMemory({ memoryId: memory_id, content, category });
      await refreshList(filters);
      pushToast("已保存记忆");
      return true;
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存记忆失败", "error");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleStatus(memory_id: string, archived: boolean): Promise<void> {
    setStatusSaving(true);
    try {
      await setMemoryStatus(memory_id, archived ? "archived" : "active");
      await Promise.all([refreshList(filters), refreshSideData()]);
      setDetailId(null);
      pushToast(archived ? "已归档" : "已恢复");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新状态失败", "error");
    } finally {
      setStatusSaving(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (!deleting || is_deleting) {
      return;
    }
    setIsDeleting(true);
    try {
      await deleteMemory(deleting.id);
      await Promise.all([refreshList(filters), refreshSideData()]);
      setDeleting(null);
      setDetailId(null);
      pushToast("已删除记忆");
      requestEvidenceCleanupRefresh();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "删除记忆失败", "error");
    } finally {
      setIsDeleting(false);
    }
  }

  const has_filter = hasActiveMemoryFilter(filters);
  const count_label = is_list_loading
    ? "加载中…"
    : is_searching
      ? total > records.length
        ? `命中 ${total} 条，当前显示 ${records.length} 条`
        : `命中 ${total} 条`
      : total > records.length
        ? `共 ${total} 条，当前显示 ${records.length} 条`
        : `共 ${total} 条`;

  const new_button = is_narrow ? (
    <CircleButton
      label="新建记忆"
      onClick={() => {
        setEditing(null);
        setEditorOpen(true);
      }}
    >
      <Plus size={19} />
    </CircleButton>
  ) : (
    <Button
      variant="primary"
      size="sm"
      onClick={() => {
        setEditing(null);
        setEditorOpen(true);
      }}
    >
      <Plus size={14} />
      新建记忆
    </Button>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {is_narrow ? (
        <MobileTopBar
          title={
            <h1 className="truncate text-[16px] font-semibold tracking-[-0.01em] text-fg">
              记忆
            </h1>
          }
          right={new_button}
        />
      ) : (
        <header className="flex h-14 shrink-0 items-center gap-2 px-6">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-fg">
              记忆
            </h1>
            <p className="truncate text-[12px] text-muted">
              AI 长期记住的关于你的事实与偏好
            </p>
          </div>
          {new_button}
        </header>
      )}

      <div
        data-page-content=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4 md:px-6 md:pb-8"
      >
        <div className="mx-auto flex w-full max-w-[880px] flex-col gap-3">
          <MemorySettingsPanel
            is_expanded={is_settings_expanded}
            on_toggle={toggleSettings}
            stats={stats}
            embedding={embedding}
            settings={settings}
            evidence_usage={evidence_usage}
            is_memory_enabled={is_memory_enabled}
            is_loading_embedding={is_loading_embedding}
            on_load_embedding={() => void handleLoadEmbedding()}
            on_import={(kind) => void handleImport(kind)}
            on_toggle_auto_recall={(enabled) => void handleToggleAutoRecall(enabled)}
            on_change_evidence_policy={(policy) => void handleChangeEvidencePolicy(policy)}
          />

          {pending_count > 0 ? (
            <div className="flex items-center gap-2 rounded-card bg-surface px-4 py-3 shadow-card">
              <span className="min-w-0 flex-1 text-[13.5px] text-fg">
                有 {pending_count} 份原始依据待处理
              </span>
              <Button size="sm" variant="secondary" onClick={requestEvidenceCleanupRefresh}>
                处理
              </Button>
            </div>
          ) : null}

          <MemoryFilterBar
            filters={filters}
            on_change={setFilters}
            on_reset={() => setFilters(DEFAULT_MEMORY_FILTERS)}
            count_label={count_label}
            is_searching={is_search_fallback}
          />

          <div className="overflow-hidden rounded-card bg-surface shadow-card">
            {is_list_loading && records.length === 0 ? (
              <p className="py-12 text-center text-[13px] text-muted">加载中…</p>
            ) : list_error ? (
              <div className="flex flex-col items-center gap-2 py-12 text-center">
                <p className="text-[13px] text-danger">{list_error}</p>
                <Button size="sm" variant="secondary" onClick={() => void refreshList(filters)}>
                  重试
                </Button>
              </div>
            ) : records.length === 0 ? (
              <EmptyState
                icon={is_searching ? <Search size={22} /> : <Brain size={22} />}
                title={
                  is_searching
                    ? "没有找到相关记忆"
                    : has_filter
                      ? "没有符合条件的记忆"
                      : "还没有记忆"
                }
                description={
                  is_searching
                    ? "换个说法再试，或改用分类、来源、时间等筛选条件。"
                    : has_filter
                      ? "试试更换关键词，或重置全部筛选条件。"
                      : "在对话里告诉 AI 你的偏好、计划或重要信息，它会自己判断要不要记住；也可以点右上角「新建记忆」手动添加。"
                }
                action={
                  has_filter ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setFilters(DEFAULT_MEMORY_FILTERS)}
                    >
                      重置筛选
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div ref={list_ref} className="divide-y divide-line">
                {records.map((memory) => (
                  <div key={memory.id} {...{ [FLIP_ITEM_ATTRIBUTE]: memory.id }}>
                    <MemoryRow memory={memory} on_open={() => setDetailId(memory.id)} />
                  </div>
                ))}
              </div>
            )}

            {!is_searching && records.length < total ? (
              <div className="border-t border-line p-3 text-center">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={is_loading_more}
                  onClick={() => void handleLoadMore()}
                >
                  {is_loading_more ? "加载中…" : "加载更多"}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {detail_id ? (
        <MemoryDetailDialog
          memory_id={detail_id}
          on_close={() => setDetailId(null)}
          on_edit={(id) => {
            const record = records.find((item) => item.id === id) ?? null;
            setDetailId(null);
            setEditing(record);
            setEditorOpen(true);
          }}
          on_toggle_status={(id, archived) => void handleToggleStatus(id, archived)}
          on_delete={(id) => {
            const record = records.find((item) => item.id === id) ?? null;
            if (record) {
              setDeleting(record);
            }
          }}
          is_status_saving={is_status_saving}
        />
      ) : null}

      {is_editor_open ? (
        <MemoryEditorDialog
          initial={editing}
          on_close={() => setEditorOpen(false)}
          on_create={handleCreate}
          on_update={handleUpdate}
          is_saving={is_saving}
          on_open_existing={(id) => setDetailId(id)}
        />
      ) : null}

      {deleting ? (
        <DeleteMemoryDialog
          memory={deleting}
          is_deleting={is_deleting}
          on_close={() => setDeleting(null)}
          on_confirm={() => void handleDelete()}
        />
      ) : null}
    </div>
  );
}

function DeleteMemoryDialog({
  memory,
  is_deleting,
  on_close,
  on_confirm,
}: {
  memory: MemoryRecord;
  is_deleting: boolean;
  on_close: () => void;
  on_confirm: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && !is_deleting && on_close()}>
      <DialogContent size="sm">
        <DialogHeader
          title="删除记忆"
          description={
            memory.evidence.length > 0
              ? "永久删除这条记忆。若没有其他记忆引用它的原始依据，会再询问是否删除原始依据。"
              : "永久删除这条记忆，无法恢复。"
          }
        />
        <DialogBody>
          <p className="line-clamp-3 whitespace-pre-wrap break-words rounded-control bg-hover px-3 py-2 text-[13.5px] leading-relaxed text-fg-soft">
            {memory.content}
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={is_deleting} onClick={on_close}>
            取消
          </Button>
          <Button variant="danger" disabled={is_deleting} onClick={on_confirm}>
            {is_deleting ? "删除中…" : "永久删除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
