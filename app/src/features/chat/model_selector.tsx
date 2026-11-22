import { ChevronDown, Cpu, Settings } from "lucide-react";
import type { ModelConfigView } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown_menu";

export interface ModelSelectorProps {
  configs: ModelConfigView[];
  selected_config_id: string | null;
  on_select_config: (config_id: string) => void;
  /** 打开模型配置页；未配置模型时也能从这里直达。 */
  on_manage_configs: () => void;
  is_inverted?: boolean;
}

/** 输入卡片内的模型选择器；未配置或多套配置都可点开菜单。 */
export function ModelSelector({
  configs,
  selected_config_id,
  on_select_config,
  on_manage_configs,
  is_inverted = false,
}: ModelSelectorProps) {
  const selected_config =
    configs.find((config) => config.id === selected_config_id) ??
    configs.find((config) => config.isDefault) ??
    configs[0] ??
    null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="本次对话使用的模型配置"
          aria-label="选择本次对话使用的模型配置"
          className={cn(
            "inline-flex h-8 max-w-[190px] items-center gap-1.5 rounded-full px-2.5 text-[11.5px]",
            "max-md:max-w-[120px]",
            is_inverted
              ? "text-white hover:bg-white/10"
              : "text-fg hover:bg-canvas",
          )}
        >
          <Cpu
            size={13}
            className={cn("shrink-0", is_inverted ? "text-[#9aa0a8]" : "text-muted")}
          />
          <span className="truncate">
            {selected_config?.name ?? (configs.length === 0 ? "未配置模型" : "选择模型")}
          </span>
          <ChevronDown
            size={12}
            className={cn("shrink-0", is_inverted ? "text-[#9aa0a8]" : "text-muted")}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[220px]">
        <DropdownMenuLabel>本次对话使用</DropdownMenuLabel>
        {configs.length === 0 ? (
          <p className="px-2 py-1.5 text-[12px] text-muted">暂无模型配置</p>
        ) : (
          configs.map((config) => (
            <DropdownMenuItem key={config.id} onSelect={() => on_select_config(config.id)}>
              <span className="min-w-0 flex-1 truncate">{config.name}</span>
              {config.id === selected_config?.id ? (
                <span className="shrink-0 text-[11px] text-accent">当前</span>
              ) : null}
              {config.isDefault ? (
                <span className="shrink-0 text-[11px] text-muted">默认</span>
              ) : null}
            </DropdownMenuItem>
          ))
        )}
        <DropdownMenuSeparator className="my-1 h-px bg-line" />
        <DropdownMenuItem onSelect={on_manage_configs}>
          <Settings size={14} />
          {configs.length === 0 ? "添加模型配置" : "管理模型配置"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
