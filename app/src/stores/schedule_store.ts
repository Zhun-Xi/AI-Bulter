import { create } from "zustand";
import {
  addScheduleAttachment,
  createSchedule,
  deleteSchedule,
  listScheduleOccurrences,
  listSchedules,
  removeScheduleAttachment,
  setScheduleStatus,
  setSubtaskStatus,
  updateSchedule,
} from "@/api/schedule_api";
import type {
  ScheduleInput,
  ScheduleKind,
  ScheduleOccurrence,
  ScheduleRecord,
  TodoStatus,
} from "@/types/domain";
import { readErrorMessage, useAppStore } from "@/stores/app_store";

/** 展开查询窗口的天数：列表/时间轴共用的「近一周」默认窗口。 */
export const OCCURRENCE_WINDOW_DAYS = 7;

interface ScheduleState {
  records: ScheduleRecord[];
  occurrences: ScheduleOccurrence[];
  /** 展开窗口起点/终点（毫秒）；null 表示尚未加载。 */
  window_start: number | null;
  window_end: number | null;
  is_loading: boolean;
  is_saving: boolean;
  last_error: string | null;
  /** 成功写操作计数：主动服务首页据此在 data_change 时重新求值。 */
  data_revision: number;
  refresh: () => Promise<void>;
  /** 按窗口刷新展开结果（时间轴/列表切换日期时调用）。 */
  refreshOccurrences: (from: number, to: number) => Promise<void>;
  save: (input: ScheduleInput) => Promise<ScheduleRecord | null>;
  saveExisting: (schedule_id: string, input: ScheduleInput) => Promise<ScheduleRecord | null>;
  remove: (schedule_id: string) => Promise<boolean>;
  toggleStatus: (
    schedule_id: string,
    status: TodoStatus,
    occurrence_start_at?: number | null,
  ) => Promise<boolean>;
  toggleSubtask: (schedule_id: string, subtask_id: string, done: boolean) => Promise<void>;
  attach: (schedule_id: string, file_path: string, name?: string | null) => Promise<ScheduleRecord | null>;
  detach: (schedule_id: string, attachment_id: string) => Promise<ScheduleRecord | null>;
}

export const useScheduleStore = create<ScheduleState>()((set, get) => {
  function reportError(error: unknown, fallback: string): string {
    const message = readErrorMessage(error, fallback);
    set({ last_error: message });
    useAppStore.getState().pushToast(message, "error");
    return message;
  }

  function markDataChanged(): void {
    set((state) => ({ data_revision: state.data_revision + 1 }));
  }

  return {
    records: [],
    occurrences: [],
    window_start: null,
    window_end: null,
    is_loading: false,
    is_saving: false,
    last_error: null,
    data_revision: 0,
    refresh: async () => {
      set({ is_loading: true, last_error: null });
      try {
        const records = await listSchedules();
        set({ records, is_loading: false });
        // 已有窗口时连带刷新展开结果，保证记录变更后时间轴同步。
        const { window_start, window_end } = get();
        if (window_start !== null && window_end !== null) {
          const occurrences = await listScheduleOccurrences(window_start, window_end);
          set({ occurrences });
        }
      } catch (error) {
        set({ is_loading: false });
        reportError(error, "加载日程失败");
      }
    },
    refreshOccurrences: async (from, to) => {
      set({ window_start: from, window_end: to });
      try {
        const occurrences = await listScheduleOccurrences(from, to);
        set({ occurrences });
      } catch (error) {
        reportError(error, "展开日程失败");
      }
    },
    save: async (input) => {
      set({ is_saving: true, last_error: null });
      try {
        const record = await createSchedule(input);
        await get().refresh();
        markDataChanged();
        return record;
      } catch (error) {
        reportError(error, "创建日程失败");
        return null;
      } finally {
        set({ is_saving: false });
      }
    },
    saveExisting: async (schedule_id, input) => {
      set({ is_saving: true, last_error: null });
      try {
        const record = await updateSchedule(schedule_id, input);
        await get().refresh();
        markDataChanged();
        return record;
      } catch (error) {
        reportError(error, "保存日程失败");
        return null;
      } finally {
        set({ is_saving: false });
      }
    },
    remove: async (schedule_id) => {
      try {
        await deleteSchedule(schedule_id);
        await get().refresh();
        markDataChanged();
        return true;
      } catch (error) {
        reportError(error, "删除日程失败");
        return false;
      }
    },
    toggleStatus: async (schedule_id, status, occurrence_start_at) => {
      try {
        await setScheduleStatus(schedule_id, status, occurrence_start_at ?? null);
        await get().refresh();
        markDataChanged();
        return true;
      } catch (error) {
        reportError(error, "更新日程状态失败");
        return false;
      }
    },
    toggleSubtask: async (schedule_id, subtask_id, done) => {
      try {
        await setSubtaskStatus(schedule_id, subtask_id, done);
        await get().refresh();
        markDataChanged();
      } catch (error) {
        reportError(error, "更新子任务失败");
      }
    },
    attach: async (schedule_id, file_path, name) => {
      try {
        const record = await addScheduleAttachment(schedule_id, file_path, name ?? null);
        await get().refresh();
        markDataChanged();
        return record;
      } catch (error) {
        reportError(error, "添加附件失败");
        return null;
      }
    },
    detach: async (schedule_id, attachment_id) => {
      try {
        const record = await removeScheduleAttachment(schedule_id, attachment_id);
        await get().refresh();
        markDataChanged();
        return record;
      } catch (error) {
        reportError(error, "删除附件失败");
        return null;
      }
    },
  };
});

/** 类型筛选选项共用。 */
export const SCHEDULE_KIND_FILTERS: (ScheduleKind | "all")[] = [
  "all",
  "todo",
  "reminder",
  "event",
];
