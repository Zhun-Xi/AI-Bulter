import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { Button, CircleButton, IconButton } from "@/ui/primitives/button";
import { GradualBlur } from "@/ui/primitives/gradual_blur";
import {
  usePageChromeStore,
  type PageHeaderAction,
  type PageHeaderConfig,
} from "./page_chrome";

/**
 * 壳层标题区宿主：只订阅 `header` 配置，不触发主内容区重渲染。
 */
export function PageHeaderHost() {
  const header = usePageChromeStore((state) => state.header);
  if (!header) {
    return null;
  }
  return <PageHeader config={header} />;
}

/**
 * 统一页面标题区：
 * - 背景：分层渐进模糊（`GradualBlur`）+ 顶部柔和过渡遮罩，内容滚动到其下方时自然虚化；
 * - 前景：左侧按钮注册区 + 标题（可选居左或居中，支持副标题与状态徽章）+ 右侧按钮注册区。
 */
export function PageHeader({ config }: { config: PageHeaderConfig }) {
  const is_narrow = useIsNarrow();
  const title_align = config.titleAlign ?? (is_narrow ? "center" : "left");
  const left_actions = config.leftActions ?? [];
  const right_actions = config.rightActions ?? [];
  const enable_blur = config.gradualBlur ?? true;

  const title_node =
    typeof config.title === "string" ? (
      <h1
        className={cn(
          "truncate font-semibold tracking-[-0.01em] text-fg",
          is_narrow ? "text-[16px]" : "text-[15px]",
        )}
      >
        {config.title}
      </h1>
    ) : (
      config.title
    );

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-20">
      {enable_blur ? (
        <>
          <GradualBlur
            position="top"
            target="parent"
            height="var(--page-header-height)"
            strength={1.6}
            divCount={6}
            curve="ease-out"
            zIndex={0}
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-[var(--page-header-height)]"
            style={{
              background:
                "linear-gradient(to bottom, color-mix(in srgb, var(--color-bg-top) 56%, transparent) 0%, transparent 100%)",
            }}
          />
        </>
      ) : null}

      <header
        className={cn(
          "pointer-events-auto relative z-10 h-[var(--page-header-height)] px-3 md:px-6",
          title_align === "center"
            ? "grid grid-cols-[minmax(44px,1fr)_minmax(0,auto)_minmax(44px,1fr)] items-center gap-2"
            : "flex items-center gap-2",
        )}
      >
        {title_align === "center" ? (
          <>
            <div className="flex min-w-0 items-center justify-start gap-1.5">
              {left_actions.map((action) => (
                <HeaderActionItem key={action.id} action={action} is_narrow={is_narrow} />
              ))}
            </div>

            <div className="min-w-0 max-w-full text-center">
              <div className="flex min-w-0 items-center justify-center gap-1.5">
                {title_node}
                {config.badge}
              </div>
              {config.subtitle ? (
                <p className="truncate text-[11.5px] leading-tight text-muted">{config.subtitle}</p>
              ) : null}
            </div>

            <div className="flex min-w-0 items-center justify-end gap-1.5">
              {right_actions.map((action) => (
                <HeaderActionItem key={action.id} action={action} is_narrow={is_narrow} />
              ))}
            </div>
          </>
        ) : (
          <>
            {left_actions.length > 0 ? (
              <div className="flex shrink-0 items-center gap-1.5">
                {left_actions.map((action) => (
                  <HeaderActionItem key={action.id} action={action} is_narrow={is_narrow} />
                ))}
              </div>
            ) : null}

            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                {title_node}
                {config.badge}
              </div>
              {config.subtitle ? (
                <p className="truncate text-[12px] text-muted">{config.subtitle}</p>
              ) : null}
            </div>

            {right_actions.length > 0 ? (
              <div className="flex shrink-0 items-center gap-1.5">
                {right_actions.map((action) => (
                  <HeaderActionItem key={action.id} action={action} is_narrow={is_narrow} />
                ))}
              </div>
            ) : null}
          </>
        )}
      </header>
    </div>
  );
}

export function HeaderActionItem({
  action,
  is_narrow,
}: {
  action: PageHeaderAction;
  is_narrow: boolean;
}) {
  if (action.render !== undefined) {
    return <>{action.render}</>;
  }

  const resolved_variant =
    action.variant ?? (action.showLabel ? "secondary" : is_narrow ? "circle" : "icon");

  if (resolved_variant === "circle") {
    return (
      <CircleButton
        label={action.label}
        title={action.title ?? action.label}
        disabled={action.disabled}
        onClick={action.onClick}
      >
        {action.icon}
      </CircleButton>
    );
  }

  if (resolved_variant === "icon") {
    return (
      <IconButton
        label={action.label}
        title={action.title ?? action.label}
        disabled={action.disabled}
        onClick={action.onClick}
        className="text-fg hover:bg-white/55"
      >
        {action.icon}
      </IconButton>
    );
  }

  return (
    <Button
      size="sm"
      variant={resolved_variant}
      title={action.title}
      disabled={action.disabled}
      onClick={action.onClick}
    >
      {action.icon}
      {action.showLabel === false ? null : action.label}
    </Button>
  );
}
