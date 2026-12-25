import { invokeCommand } from "@/api/transport";
import type {
  ProactiveHomeState,
  ProactiveServiceView,
  ProactiveTrigger,
} from "@/types/domain";

/** 求值主动服务首页三态与小组件；仅 home_open 可能写首开日期。 */
export function resolveProactiveHome(trigger: ProactiveTrigger): Promise<ProactiveHomeState> {
  return invokeCommand<ProactiveHomeState>("resolve_proactive_home", { trigger });
}

/** 管理/诊断：已注册主动服务摘要。 */
export function listProactiveServices(): Promise<ProactiveServiceView[]> {
  return invokeCommand<ProactiveServiceView[]>("list_proactive_services");
}
