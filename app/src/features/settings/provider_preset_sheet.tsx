import { Check, SlidersHorizontal } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import {
  CUSTOM_PROVIDER_ID,
  MODEL_PROVIDER_PRESETS,
  type ModelProviderPreset,
} from "@/shared/lib/model_provider_presets";
import { ProviderBrandIcon } from "@/features/chat/model_brand_icons";
import { Sheet } from "@/ui/primitives/sheet";

export interface ProviderPresetSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selected_preset_id: string;
  on_select: (preset: ModelProviderPreset) => void;
}

const BUILTIN_PRESETS = MODEL_PROVIDER_PRESETS.filter(
  (preset) => preset.id !== CUSTOM_PROVIDER_ID,
);
const CUSTOM_PRESET = MODEL_PROVIDER_PRESETS.find(
  (preset) => preset.id === CUSTOM_PROVIDER_ID,
)!;

/**
 * 编辑供应商页使用的「选择供应商」弹层：
 * 沿用模型选择器二级 Sheet 的设计令牌，上方网格展示预设服务商，底部整行提供「自定义供应商」。
 */
export function ProviderPresetSheet({
  open,
  onOpenChange,
  selected_preset_id,
  on_select,
}: ProviderPresetSheetProps) {
  function pick(preset: ModelProviderPreset): void {
    on_select(preset);
    onOpenChange(false);
  }

  const is_custom_active = selected_preset_id === CUSTOM_PROVIDER_ID;

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="选择供应商"
      desktop_width_class="max-w-[500px]"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-[calc(var(--safe-bottom)+16px)] pt-1">
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <p className="mb-2 text-[12px] font-medium text-fg-soft">供应商预设</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {BUILTIN_PRESETS.map((preset) => {
              const is_active = selected_preset_id === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={is_active}
                  onClick={() => pick(preset)}
                  className={cn(
                    "flex min-h-[54px] min-w-0 items-center gap-2.5 rounded-[11px] px-3 py-2.5 text-left",
                    "transition-[background-color,color,scale,box-shadow] duration-[var(--duration-quick)] ease-[var(--ease-out)] active:scale-[0.98]",
                    is_active
                      ? "bg-accent text-accent-fg shadow-[0_2px_10px_-3px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
                      : "bg-fg/[0.045] text-fg hover:bg-fg/[0.075] active:bg-fg/[0.11]",
                  )}
                >
                  <ProviderBrandIcon
                    config={{ name: preset.label, baseUrl: preset.base_url }}
                    size={20}
                    mono={is_active}
                    className="inline-flex shrink-0 items-center justify-center"
                  />
                  <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium">
                    {preset.label}
                  </span>
                  {is_active ? (
                    <span
                      aria-hidden="true"
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-white/25 text-accent-fg"
                    >
                      <Check size={10} strokeWidth={3} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          role="radio"
          aria-checked={is_custom_active}
          onClick={() => pick(CUSTOM_PRESET)}
          className={cn(
            "flex min-h-[50px] w-full shrink-0 items-center gap-3 rounded-[11px] px-3.5 py-2.5 text-left",
            "transition-[background-color,color,scale,box-shadow] duration-[var(--duration-quick)] ease-[var(--ease-out)] active:scale-[0.98]",
            is_custom_active
              ? "bg-accent text-accent-fg shadow-[0_2px_10px_-3px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
              : "bg-fg/[0.045] text-fg hover:bg-fg/[0.075] active:bg-fg/[0.11]",
          )}
        >
          <span className="inline-flex size-5 shrink-0 items-center justify-center">
            <SlidersHorizontal size={18} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium">
            自定义供应商
          </span>
          <span
            aria-hidden="true"
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded-full",
              is_custom_active ? "bg-white/25 text-accent-fg" : "text-transparent",
            )}
          >
            <Check size={12} strokeWidth={3} />
          </span>
        </button>
      </div>
    </Sheet>
  );
}
