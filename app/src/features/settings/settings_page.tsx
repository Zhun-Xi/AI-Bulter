import { useNavigate } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { useSettingsEmbedded } from "./settings_embedded";
import { GroupCard, GroupLabel, SettingRow } from "@/ui/primitives/surface";
import { ElasticScrollView } from "@/ui/primitives/elastic_scroll";
import {
  CONNECTOR_SETTINGS_ENTRIES,
  GENERAL_SETTINGS_ENTRIES,
} from "@/app/shell/nav_entries";
import { usePageChrome } from "@/app/shell/page_chrome";
import { useRouteBack } from "@/app/navigation";

/**
 * 设置首页（仿图2）：浅底、白色大圆角分组卡、卡内「图标 + 标签 + 右箭头」。
 *
 * 手机上整页推入、隐藏底栏，左上是返回钮；桌面端弹层内只渲染内容，
 * 左右两栏与玻璃背景由外层设置面板承担。
 */
export function SettingsPage() {
  const is_narrow = useIsNarrow();
  const is_embedded = useSettingsEmbedded();
  const navigate = useNavigate();
  const goBack = useRouteBack();

  function go(to: string): void {
    void navigate(to);
  }

  usePageChrome(
    {
      header: is_narrow
        ? {
            title: "设置",
            titleAlign: "center",
            leftActions: [
              {
                id: "back",
                label: "返回",
                icon: <ChevronLeft size={20} />,
                variant: "circle",
                onClick: goBack,
              },
            ],
          }
        : null,
      tabBar: false,
    },
    !is_embedded,
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ElasticScrollView
        data-page-content=""
        className={cn(
          "min-h-0 flex-1 pb-6",
          is_embedded
            ? "px-6 py-6"
            : "px-4 pt-[calc(8px+var(--page-header-offset))] md:px-6 md:py-6",
        )}
      >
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
      </ElasticScrollView>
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
  const is_embedded = useSettingsEmbedded();
  const goBack = useRouteBack();

  usePageChrome(
    {
      header: {
        title,
        subtitle: is_narrow ? undefined : description,
        titleAlign: is_narrow ? "center" : "left",
        leftActions: is_narrow
          ? [
              {
                id: "back",
                label: "返回",
                icon: <ChevronLeft size={20} />,
                variant: "circle",
                onClick: goBack,
              },
            ]
          : [],
      },
      tabBar: false,
    },
    !is_embedded,
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {is_embedded ? (
        <div className="shrink-0 px-6 pb-1 pt-5">
          <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-fg">{title}</h1>
          {description ? (
            <p className="mt-1 text-[12.5px] leading-relaxed text-fg-soft">{description}</p>
          ) : null}
        </div>
      ) : null}
      <ElasticScrollView
        data-page-content=""
        className={cn(
          "min-h-0 flex-1",
          is_embedded
            ? "px-6 pb-6 pt-3"
            : "px-4 pb-6 pt-[calc(8px+var(--page-header-offset))] md:px-6 md:pt-[calc(12px+var(--page-header-offset))]",
        )}
      >
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
          {!is_embedded && is_narrow && description ? (
            <p className="text-[12.5px] leading-relaxed text-muted">{description}</p>
          ) : null}
          {children}
        </div>
      </ElasticScrollView>
    </div>
  );
}
