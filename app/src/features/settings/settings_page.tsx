import { useNavigate } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { CircleButton } from "@/ui/primitives/button";
import { GroupCard, GroupLabel, SettingRow } from "@/ui/primitives/surface";
import {
  CONNECTOR_SETTINGS_ENTRIES,
  GENERAL_SETTINGS_ENTRIES,
} from "@/app/shell/nav_entries";
import { navigateWithTransition } from "@/app/shell/navigate_with_transition";

/**
 * 设置首页（仿图2）：浅底、白色大圆角分组卡、卡内「图标 + 标签 + 右箭头」。
 *
 * 手机上整页推入、隐藏底栏，左上是返回钮；桌面端侧栏已经承担导航，
 * 这里只渲染内容。
 */
export function SettingsPage() {
  const is_narrow = useIsNarrow();
  const navigate = useNavigate();

  function go(to: string): void {
    navigateWithTransition(navigate, to);
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {is_narrow ? (
        <header className="flex h-14 shrink-0 items-center gap-2 px-3">
          <CircleButton label="返回" onClick={() => navigate(-1)}>
            <ChevronLeft size={20} />
          </CircleButton>
          <h1 className="min-w-0 flex-1 truncate text-center text-[16px] font-semibold tracking-[-0.01em] text-fg">
            设置
          </h1>
          <span className="w-11 shrink-0" />
        </header>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 md:px-6 md:py-6">
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-5">
          <section className="flex flex-col gap-2">
            <GroupLabel>连接器</GroupLabel>
            <GroupCard>
              {CONNECTOR_SETTINGS_ENTRIES.map((entry) => (
                <SettingRow
                  key={entry.to}
                  icon={<entry.icon size={19} />}
                  label={entry.label}
                  onClick={() => go(entry.to)}
                />
              ))}
            </GroupCard>
          </section>

          <section className="flex flex-col gap-2">
            <GroupLabel>通用</GroupLabel>
            <GroupCard>
              {GENERAL_SETTINGS_ENTRIES.map((entry) => (
                <SettingRow
                  key={entry.to}
                  icon={<entry.icon size={19} />}
                  label={entry.label}
                  onClick={() => go(entry.to)}
                />
              ))}
            </GroupCard>
          </section>
        </div>
      </div>
    </div>
  );
}

/**
 * 设置子页的外壳：窄屏带返回钮的标题条，桌面端只有标题。
 *
 * 内容区统一留出内边距与最大宽度，各子页只管自己的分组卡。
 */
export function SettingsDetailLayout({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  const is_narrow = useIsNarrow();
  const navigate = useNavigate();

  return (
    <div className="flex h-full min-h-0 flex-col">
      {is_narrow ? (
        <header className="flex h-14 shrink-0 items-center gap-2 px-3">
          <CircleButton label="返回" onClick={() => navigate(-1)}>
            <ChevronLeft size={20} />
          </CircleButton>
          <h1 className="min-w-0 flex-1 truncate text-center text-[16px] font-semibold tracking-[-0.01em] text-fg">
            {title}
          </h1>
          <span className="w-11 shrink-0" />
        </header>
      ) : (
        <header className="flex shrink-0 flex-col gap-0.5 px-6 pb-2 pt-5">
          <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-fg">{title}</h1>
          {description ? <p className="text-[12.5px] text-muted">{description}</p> : null}
        </header>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 md:px-6">
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
          {is_narrow && description ? (
            <p className="text-[12.5px] leading-relaxed text-muted">{description}</p>
          ) : null}
          {children}
        </div>
      </div>
    </div>
  );
}
