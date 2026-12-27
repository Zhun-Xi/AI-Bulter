import { useCallback, useEffect, useMemo, useState } from "react";
import { Brain, Plus, Search, Settings2 } from "lucide-react";
import type {
  MemoryCategory,
  MemoryEvidencePolicy,
  MemoryEvidenceUsage,
  MemoryRecord,
  MemorySettings,
  MemoryStats,
} from "@/types/domain";
import {
  createMemory,
  deleteMemory,
  getMemoryEvidenceUsage,
  getMemorySettings,
  getMemoryStats,
  listMemories,
  listPendingEvidenceCleanups,
  saveMemorySettings,
  searchMemories,
  setMemoryStatus,
  updateMemory,
  type CreateMemoryResult,
} from "@/api/memory_api";
import { useAppStore } from "@/stores/app_store";
import { useMemoryEmbeddingStore } from "@/stores/memory_embedding_store";
import { Button } from "@/ui/primitives/button";
import { ElasticScrollView } from "@/ui/primitives/elastic_scroll";
import { Alert } from "@/ui/primitives/alert";
import { EmptyState } from "@/ui/primitives/feedback";
import { GroupLabel, Surface } from "@/ui/primitives/surface";
import { usePageChrome, type PageHeaderAction } from "@/app/shell/page_chrome";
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
import { MemorySettingsSheet, MemoryStatusBanner } from "./memory_settings_panel";
import { MemoryDetailDialog } from "./memory_detail_dialog";
import { MemoryEditorDialog, MemoryRow } from "./memory_editor_dialog";
import { readMemoryServerEnabled } from "./import_memory_model";

const SEARCH_LIMIT = 50;
const LIST_PAGE_SIZE = 50;
const DAY_MS = 86_400_000;

interface MemoryTimeGroup {
  key: string;
  label: string;
  items: MemoryRecord[];
}

function groupMemoriesByTime(records: MemoryRecord[]): MemoryTimeGroup[] {
  const now = new Date();
  const today_start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const week_start = today_start - 6 * DAY_MS;
  const month_start = today_start - 29 * DAY_MS;

  const buckets: MemoryTimeGroup[] = [
    { key: "today", label: "今天", items: [] },
    { key: "week", label: "近 7 天", items: [] },
    { key: "month", label: "近 30 天", items: [] },
    { key: "older", label: "更早", items: [] },
  ];

  for (const record of records) {
    if (record.updatedAt >= today_start) {
      buckets[0].items.push(record);
    } else if (record.updatedAt >= week_start) {
      buckets[1].items.push(record);
    } else if (record.updatedAt >= month_start) {
      buckets[2].items.push(record);
    } else {
      buckets[3].items.push(record);
    }
  }

  return buckets.filter((group) => group.items.length > 0);
}

/**
 * 记忆页：筛选、列表、状态提示与三个 Sheet（设置 / 详情 / 编辑）。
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
  const embedding = useMemoryEmbeddingStore((state) => state.status);
  const refreshEmbedding = useMemoryEmbeddingStore((state) => state.refresh);
  const [settings, setSettings] = useState<MemorySettings | null>(null);
  const [evidence_usage, setEvidenceUsage] = useState<MemoryEvidenceUsage | null>(null);
  const [pending_count, setPendingCount] = useState(0);
  const [is_memory_enabled, setMemoryEnabled] = useState(false);
  const [is_settings_open, setSettingsOpen] = useState(false);

  const [detail_id, setDetailId] = useState<string | null>(null);
  const [editing, setEditing] = useState<MemoryRecord | null>(null);
  const [is_editor_open, setEditorOpen] = useState(false);
  const [deleting, setDeleting] = useState<MemoryRecord | null>(null);
  const [is_saving, setSaving] = useState(false);
  const [is_status_saving, setStatusSaving] = useState(false);
  const [is_deleting, setIsDeleting] = useState(false);

  const is_searching = filters.query.trim().length > 0;
  const list_ref = useFlipList<HTMLDivElement>([records]);

  const time_groups = useMemo(
    () => (is_searching ? [] : groupMemoriesByTime(records)),
    [is_searching, records],
  );
  const should_show_groups = !is_searching && time_groups.length > 1;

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

  // 记忆模型状态：进入页面拉一次，仅在下载中时轮询，与模型配置页共享同一份状态。
  useEffect(() => {
    void refreshEmbedding();
  }, [refreshEmbedding]);

  useEffect(() => {
    if (embedding?.localState !== "loading" || embedding.phase !== "downloading") {
      return;
    }
    const timer = window.setInterval(() => void refreshEmbedding(), 1200);
    return () => window.clearInterval(timer);
  }, [embedding?.localState, embedding?.phase, refreshEmbedding]);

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
        ? `命中 ${total} 条，显示 ${records.length} 条`
        : `命中 ${total} 条`
      : total > records.length
        ? `共 ${total} 条，显示 ${records.length} 条`
        : `共 ${total} 条`;

  const has_settings_alert =
    embedding?.state === "failed" ||
    (embedding?.state === "loading" && embedding.phase === "downloading");

  const settings_action: PageHeaderAction = {
    id: "memory-settings",
    label: "记忆设置",
    title: "记忆设置",
    variant: is_narrow ? "circle" : "icon",
    icon: (
      <span className="relative inline-flex items-center justify-center">
        <Settings2 size={is_narrow ? 18 : 16} />
        {has_settings_alert ? (
          <span
            aria-hidden="true"
            className={
              embedding?.state === "failed"
                ? "absolute -right-0.5 -top-0.5 size-2 rounded-pill bg-danger"
                : "absolute -right-0.5 -top-0.5 size-2 rounded-pill bg-accent"
            }
          />
        ) : null}
      </span>
    ),
    onClick: () => setSettingsOpen(true),
  };

  const new_memory_action: PageHeaderAction = {
    id: "new-memory",
    label: "新建记忆",
    icon: <Plus size={is_narrow ? 19 : 14} />,
    variant: is_narrow ? "circle" : "primary",
    onClick: () => {
      setEditing(null);
      setEditorOpen(true);
    },
  };

  usePageChrome({
    header: {
      title: "记忆",
      subtitle: is_narrow ? undefined : "AI 长期记住的关于你的事实与偏好",
      titleAlign: is_narrow ? "center" : "left",
      leftActions: is_narrow ? [settings_action] : undefined,
      rightActions: is_narrow ? [new_memory_action] : [settings_action, new_memory_action],
    },
    tabBar: { visible: true, scrim: records.length > 0 },
  });

  function renderMemoryRow(memory: MemoryRecord) {
    return (
      <div key={memory.id} {...{ [FLIP_ITEM_ATTRIBUTE]: memory.id }}>
        <MemoryRow
          memory={memory}
          on_open={() => setDetailId(memory.id)}
          on_edit={() => {
            setEditing(memory);
            setEditorOpen(true);
          }}
          on_toggle_status={() => void handleToggleStatus(memory.id, memory.status !== "archived")}
          on_delete={() => setDeleting(memory)}
          is_status_saving={is_status_saving}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ElasticScrollView
        data-page-content=""
        className="min-h-0 flex-1 px-3 pb-[calc(16px+var(--mobile-tab-bar-offset))] pt-[calc(8px+var(--page-header-offset))] md:px-6 md:pb-8"
      >
        <div className="mx-auto flex w-full max-w-[780px] flex-col gap-3">
          <MemoryStatusBanner
            embedding={embedding}
            pending_count={pending_count}
            on_open_cleanup={requestEvidenceCleanupRefresh}
          />

          <MemoryFilterBar
            filters={filters}
            on_change={setFilters}
            on_reset={() => setFilters(DEFAULT_MEMORY_FILTERS)}
            count_label={count_label}
            is_searching={is_search_fallback}
          />

          {is_list_loading && records.length === 0 ? (
            <Surface className="py-12 text-center text-[13px] text-muted">加载中…</Surface>
          ) : list_error ? (
            <Surface className="flex flex-col items-center gap-2 py-12 text-center">
              <p className="text-[13px] text-danger">{list_error}</p>
              <Button size="sm" variant="secondary" onClick={() => void refreshList(filters)}>
                重试
              </Button>
            </Surface>
          ) : records.length === 0 ? (
            <Surface>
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
            </Surface>
          ) : should_show_groups ? (
            <div ref={list_ref} className="flex flex-col gap-4">
              {time_groups.map((group) => (
                <section key={group.key} className="flex flex-col gap-1.5">
                  <GroupLabel className="flex items-center justify-between">
                    <span>{group.label}</span>
                    <span className="tabular-nums text-[11.5px] font-normal text-muted">
                      {group.items.length}
                    </span>
                  </GroupLabel>
                  <Surface className="divide-y divide-line overflow-hidden">
                    {group.items.map(renderMemoryRow)}
                  </Surface>
                </section>
              ))}
            </div>
          ) : (
            <Surface className="overflow-hidden">
              <div ref={list_ref} className="divide-y divide-line">
                {records.map(renderMemoryRow)}
              </div>
            </Surface>
          )}

          {!is_searching && records.length < total ? (
            <div className="pt-1 text-center">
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
      </ElasticScrollView>

      <MemorySettingsSheet
        open={is_settings_open}
        onOpenChange={setSettingsOpen}
        stats={stats}
        embedding={embedding}
        settings={settings}
        evidence_usage={evidence_usage}
        is_memory_enabled={is_memory_enabled}
        on_toggle_auto_recall={(enabled) => void handleToggleAutoRecall(enabled)}
        on_change_evidence_policy={(policy) => void handleChangeEvidencePolicy(policy)}
      />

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

      <Alert
        open={deleting !== null}
        onOpenChange={(open) => !open && !is_deleting && setDeleting(null)}
        title="删除记忆"
        description={
          deleting && deleting.evidence.length > 0
            ? "永久删除这条记忆。若没有其他记忆引用它的原始依据，会再询问是否删除原始依据。"
            : "永久删除这条记忆，无法恢复。"
        }
        actions={[
          {
            label: "取消",
            variant: "cancel",
            disabled: is_deleting,
            onClick: () => setDeleting(null),
          },
          {
            label: is_deleting ? "删除中…" : "永久删除",
            variant: "destructive",
            disabled: is_deleting,
            onClick: () => void handleDelete(),
          },
        ]}
      >
        {deleting ? (
          <p className="line-clamp-3 whitespace-pre-wrap break-words rounded-control bg-fg/[0.06] px-3 py-2 text-[13.5px] leading-relaxed text-fg-soft">
            {deleting.content}
          </p>
        ) : null}
      </Alert>
    </div>
  );
}
