import { ChevronDown, Cpu } from "lucide-react";
import type { ModelConfigView } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown_menu";

export interface ModelSelectorProps {
  configs: ModelConfigView[];
  selected_config_id: string | null;
  on_select_config: (config_id: string) => void;
  is_inverted?: boolean;
}

/** 输入卡片内的模型选择器；仅一套配置时退化为静态文字。 */
export function ModelSelector({
  configs,
  selected_config_id,
  on_select_config,
  is_inverted = false,
}: ModelSelectorProps) {
  const selected_config =
    configs.find((config) => config.id === selected_config_id) ??
    configs.find((config) => config.isDefault) ??
    configs[0] ??
    null;

  if (configs.length < 2) {
    return (
      <span
        className={cn(
          "flex h-8 max-w-[180px] items-center gap-1.5 px-2 text-[11.5px] max-md:max-w-[110px]",
          is_inverted ? "text-[#9aa0a8]" : "text-muted",
        )}
        title="本次对话使用的模型配置"
      >
        <Cpu size={13} className="shrink-0" />
        <span className="truncate">{selected_config?.name ?? "未配置模型"}</span>
      </span>
    );
  }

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
          <span className="truncate">{selected_config?.name ?? "选择模型"}</span>
          <ChevronDown
            size={12}
            className={cn("shrink-0", is_inverted ? "text-[#9aa0a8]" : "text-muted")}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[220px]">
        <DropdownMenuLabel>本次对话使用</DropdownMenuLabel>
        {configs.map((config) => (
          <DropdownMenuItem key={config.id} onSelect={() => on_select_config(config.id)}>
            <span className="min-w-0 flex-1 truncate">{config.name}</span>
            {config.id === selected_config?.id ? (
              <span className="shrink-0 text-[11px] text-accent">当前</span>
            ) : null}
            {config.isDefault ? (
              <span className="shrink-0 text-[11px] text-muted">默认</span>
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
