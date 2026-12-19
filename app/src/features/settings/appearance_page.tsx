import { Check } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useTheme } from "@/theme/theme_provider";
import { THEMES, type ThemeId } from "@/theme/themes";
import { GroupCard, GroupLabel } from "@/ui/primitives/surface";
import { SettingsDetailLayout } from "./settings_page";

/** 外观设置：三套主题的预览卡，选中即切换（全端生效）。 */
export function AppearancePage() {
  const { theme, setTheme } = useTheme();

  return (
    <SettingsDetailLayout title="外观" description="切换应用的主题配色，手机与电脑同步生效。">
      <section className="flex flex-col gap-2">
        <GroupLabel>主题</GroupLabel>
        <GroupCard className="p-3">
          <div className="grid grid-cols-3 gap-2">
            {THEMES.map((item) => (
              <ThemeCard
                key={item.id}
                id={item.id}
                label={item.label}
                description={item.description}
                preview={item.preview}
                is_selected={theme === item.id}
                on_select={() => setTheme(item.id)}
              />
            ))}
          </div>
        </GroupCard>
      </section>

      <section className="flex flex-col gap-2">
        <GroupLabel>说明</GroupLabel>
        <GroupCard className="px-4 py-3">
          <p className="text-[13px] leading-relaxed text-fg-soft">
            切换主题时界面会做一次交叉淡入。系统开启「减少动态效果」时直接切换，不做过渡。
          </p>
        </GroupCard>
      </section>
    </SettingsDetailLayout>
  );
}

function ThemeCard({
  id,
  label,
  description,
  preview,
  is_selected,
  on_select,
}: {
  id: ThemeId;
  label: string;
  description: string;
  preview: [string, string, string];
  is_selected: boolean;
  on_select: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={is_selected}
      aria-label={label}
      onClick={on_select}
      className={cn(
        "flex flex-col gap-2 rounded-control p-1.5 text-left transition-colors",
        is_selected ? "bg-accent-soft" : "hover:bg-hover",
      )}
    >
      <span
        className={cn(
          "relative block aspect-[9/16] w-full overflow-hidden rounded-[10px]",
          is_selected && "ring-2 ring-accent",
        )}
        style={{
          background: `linear-gradient(180deg, ${preview[0]} 0%, ${preview[1]} 46%, ${preview[2]} 100%)`,
        }}
      >
        {/* 缩略图里画两条白卡片，暗示真实界面的观感。 */}
        <span className="absolute inset-x-2 top-3 h-3 rounded-pill bg-white/85" />
        <span className="absolute inset-x-2 top-8 h-8 rounded-[8px] bg-white/85" />
        <span className="absolute inset-x-2 bottom-2 h-4 rounded-pill bg-white/90" />
        {is_selected ? (
          <span className="absolute right-1.5 top-1.5 flex size-4 items-center justify-center rounded-full bg-accent text-accent-fg">
            <Check size={11} />
          </span>
        ) : null}
      </span>
      <span className="px-0.5">
        <span className="block truncate text-[13.5px] font-medium text-fg">{label}</span>
        <span className="block truncate text-[11.5px] text-muted">{description}</span>
      </span>
      <span className="sr-only">{id}</span>
    </button>
  );
}
