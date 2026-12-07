import { isTauriEnv, invokeCommand } from "@/api/transport";
import { pick_file_paths } from "@/api/document_api";
import type {
  DeleteScheduleResult,
  ReminderMethod,
  ScheduleInput,
  ScheduleKind,
  ScheduleOccurrence,
  ScheduleRecord,
  TodoStatus,
} from "@/types/domain";

/** 桌面端走系统文件对话框；浏览器预览走隐藏 file input，只有文件名没有路径。 */
export interface ScheduleFilePick {
  name: string;
  /** 桌面端为本地绝对路径；浏览器预览为 null。 */
  path: string | null;
}

/** 按类型与关键词列出日程；`kind`/`query` 不传表示不过滤。 */
export function listSchedules(
  kind?: ScheduleKind | null,
  query?: string | null,
): Promise<ScheduleRecord[]> {
  return invokeCommand<ScheduleRecord[]>("list_schedules", {
    kind: kind ?? null,
    query: normalizeOptionalText(query),
  });
}

/** 模糊检索（标题/详情），空关键词返回空数组。 */
export function searchSchedules(query: string, limit?: number | null): Promise<ScheduleRecord[]> {
  return invokeCommand<ScheduleRecord[]>("search_schedules", {
    query,
    limit: limit ?? null,
  });
}

export function getSchedule(schedule_id: string): Promise<ScheduleRecord> {
  return invokeCommand<ScheduleRecord>("get_schedule", { scheduleId: schedule_id });
}

export function createSchedule(input: ScheduleInput): Promise<ScheduleRecord> {
  return invokeCommand<ScheduleRecord>("create_schedule", { input });
}

/** 整体更新：附件保留；按次完成状态在起点、重复规则或类型变化时会被清空。 */
export function updateSchedule(schedule_id: string, input: ScheduleInput): Promise<ScheduleRecord> {
  return invokeCommand<ScheduleRecord>("update_schedule", {
    scheduleId: schedule_id,
    input,
  });
}

export function deleteSchedule(schedule_id: string): Promise<DeleteScheduleResult> {
  return invokeCommand<DeleteScheduleResult>("delete_schedule", { scheduleId: schedule_id });
}

/** 切换待办状态；重复待办必须传 occurrence_start_at（某一次的 startAt）。 */
export function setScheduleStatus(
  schedule_id: string,
  status: TodoStatus,
  occurrence_start_at?: number | null,
): Promise<ScheduleRecord> {
  return invokeCommand<ScheduleRecord>("set_schedule_status", {
    scheduleId: schedule_id,
    status,
    occurrenceStartAt: occurrence_start_at ?? null,
  });
}

export function setSubtaskStatus(
  schedule_id: string,
  subtask_id: string,
  done: boolean,
): Promise<ScheduleRecord> {
  return invokeCommand<ScheduleRecord>("set_subtask_status", {
    scheduleId: schedule_id,
    subtaskId: subtask_id,
    done,
  });
}

/** 展开某时间窗口内的全部 occurrence（重复日程动态展开），按开始时间升序。 */
export function listScheduleOccurrences(
  from: number,
  to: number,
  kind?: ScheduleKind | null,
): Promise<ScheduleOccurrence[]> {
  return invokeCommand<ScheduleOccurrence[]>("list_schedule_occurrences", {
    from,
    to,
    kind: kind ?? null,
  });
}

export function addScheduleAttachment(
  schedule_id: string,
  file_path: string,
  name?: string | null,
): Promise<ScheduleRecord> {
  return invokeCommand<ScheduleRecord>("add_schedule_attachment", {
    scheduleId: schedule_id,
    filePath: file_path,
    name: normalizeOptionalText(name),
  });
}

export function removeScheduleAttachment(
  schedule_id: string,
  attachment_id: string,
): Promise<ScheduleRecord> {
  return invokeCommand<ScheduleRecord>("remove_schedule_attachment", {
    scheduleId: schedule_id,
    attachmentId: attachment_id,
  });
}

export function openScheduleAttachment(schedule_id: string, attachment_id: string): Promise<void> {
  return invokeCommand<void>("open_schedule_attachment", {
    scheduleId: schedule_id,
    attachmentId: attachment_id,
  });
}

/** 选择一个日程附件文件；用户取消时返回 null。 */
export async function pick_schedule_file(): Promise<ScheduleFilePick | null> {
  if (isTauriEnv()) {
    // Android 上 plugin-dialog 只回 content:// URI，交给原生桥复制成真实路径。
    const picked = await pick_file_paths({
      extensions: ["*"],
      multiple: false,
      filters: [{ name: "全部文件", extensions: ["*"] }],
    });
    const first = picked[0];
    return first ? { name: first.name, path: first.path } : null;
  }
  const files = await pick_browser_files();
  const first = files[0];
  return first ? { name: first.name, path: null } : null;
}

function pick_browser_files(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.style.display = "none";
    document.body.appendChild(input);
    let settled = false;
    const finish = (files: File[]): void => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(arm_timer);
      window.removeEventListener("focus", handle_window_focus);
      input.remove();
      resolve(files);
    };
    // 对话框刚打开时可能伴随窗口焦点变化，延迟武装后再监听，避免误判为空选择。
    let is_focus_armed = false;
    function handle_window_focus(): void {
      if (!is_focus_armed) {
        return;
      }
      window.setTimeout(() => finish(Array.from(input.files ?? [])), 400);
    }
    const arm_timer = window.setTimeout(() => {
      is_focus_armed = true;
    }, 500);
    input.addEventListener("change", () => {
      finish(Array.from(input.files ?? []));
    });
    input.addEventListener("cancel", () => finish([]));
    window.addEventListener("focus", handle_window_focus);
    input.click();
  });
}

/** 提醒方式展示顺序。 */
export const REMINDER_METHOD_ORDER: ReminderMethod[] = ["alarm", "popup"];

/** 空串与纯空白按未传处理，与后端 `Option<String>` 归一化保持一致。 */
function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}
