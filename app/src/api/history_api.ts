import { invokeCommand } from "@/api/transport";
import type { HistoryPage, ListHistoryRoundsParams } from "@/types/domain";

/** 全历史轮次键集分页；direction=older 初始加载最新一页，newer 用于增量补新。 */
export function listHistoryRounds(params: ListHistoryRoundsParams): Promise<HistoryPage> {
  return invokeCommand<HistoryPage>("list_history_rounds", { params });
}
