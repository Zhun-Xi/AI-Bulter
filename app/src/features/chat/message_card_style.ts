import { cn } from "@/shared/lib/cn";

/**
 * AI 消息容器统一配方。
 *
 * - 外层统一 20px 圆角（rounded-card）与 16/12 内边距（px-4 py-3），贴近 AI 正文气泡；
 * - 实心白卡（正文 / 功能卡 / 已保存项 / 审批卡）使用 bg-surface + shadow-card；
 * - 建议操作卡保留虚线边框和更轻的半透明白底、不加阴影，表达「尚未落库的待添加动作」；
 * - 可交互卡片各自带 hover 反馈，卡片内部子项继续用 12px 的 rounded-control 灰底行。
 */
export type MessageCardVariant =
  | "content"
  | "feature"
  | "record"
  | "suggestion"
  | "approval"
  | "muted";

export interface MessageCardRecipe {
  /** 视觉壳层：圆角、背景、阴影/边框、基础文字色。 */
  shell_class: string;
  /** 内边距与内容排版层。 */
  inner_class: string;
  /** 可交互变体的悬停态与过渡。 */
  interactive_class: string;
  /** AnimatedBubble 的 clip-path 裁剪圆角，与 rounded-card 保持一致。 */
  clip_radius: string;
}

const CARD_INNER = "px-4 py-3";
const SOLID_SHELL = "rounded-card bg-surface text-fg shadow-card";

export const MESSAGE_CARD_RECIPES: Record<MessageCardVariant, MessageCardRecipe> = {
  content: {
    shell_class: SOLID_SHELL,
    inner_class: cn(CARD_INNER, "text-[15px] leading-[1.7]"),
    interactive_class: "",
    clip_radius: "20px",
  },
  feature: {
    shell_class: SOLID_SHELL,
    inner_class: CARD_INNER,
    interactive_class: "",
    clip_radius: "20px",
  },
  approval: {
    shell_class: SOLID_SHELL,
    inner_class: CARD_INNER,
    interactive_class: "",
    clip_radius: "20px",
  },
  record: {
    shell_class: SOLID_SHELL,
    inner_class: CARD_INNER,
    interactive_class: cn(
      "transition-[box-shadow,color] duration-[var(--duration-instant)]",
      "hover:ring-1 hover:ring-line-strong",
    ),
    clip_radius: "20px",
  },
  suggestion: {
    shell_class: "rounded-card border border-dashed border-line-strong bg-surface/60 text-fg",
    inner_class: CARD_INNER,
    interactive_class: cn(
      "transition-colors duration-[var(--duration-instant)]",
      "hover:border-accent hover:bg-surface/80 hover:text-accent",
    ),
    clip_radius: "20px",
  },
  muted: {
    shell_class: "rounded-card bg-surface/70 text-muted",
    inner_class: cn(CARD_INNER, "text-[15px] leading-[1.7]"),
    interactive_class: "",
    clip_radius: "20px",
  },
};

/** 卡片内可点击子项的标题与辅助说明。 */
export const MESSAGE_CARD_TITLE_CLASS = "truncate text-[14px] leading-[1.5]";

/** 卡片头部的图标底座：28px 浅强调底 + 强调色图标。 */
export const MESSAGE_CARD_ICON_TILE_CLASS =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent";

/** 卡片内分类 / 类型 / 状态标签的基础样式。 */
export const MESSAGE_CARD_TAG_CLASS =
  "inline-flex items-center gap-1 rounded-pill px-1.5 text-[11px] font-medium leading-[18px]";

/** 虚线 suggestion 卡片里的幽灵操作胶囊。 */
export const MESSAGE_CARD_GHOST_ACTION_CLASS =
  "inline-flex shrink-0 items-center gap-1 rounded-pill bg-accent-soft px-2.5 py-1.5 text-[12px] font-medium text-accent transition-colors duration-[var(--duration-instant)] group-hover/card:bg-accent group-hover/card:text-accent-fg";

/** 虚线 suggestion 卡片里的幽灵对象占位块。 */
export const MESSAGE_CARD_GHOST_TILE_CLASS =
  "inline-flex shrink-0 items-center justify-center rounded-[11px] border border-dashed border-line-strong bg-surface/60 text-muted";

/** 卡片内部子项统一使用 12px 灰底行，不抢外层 20px 卡片的层级。 */
export const MESSAGE_CARD_ROW_CLASS = "rounded-control bg-hover/65 px-3 py-2";

/** 普通卡片 / 按钮直接使用的完整 class：壳层 + 内边距 + 交互态 + 额外布局。 */
export function messageCardClass(variant: MessageCardVariant, ...extra: string[]): string {
  const recipe = MESSAGE_CARD_RECIPES[variant];
  return cn(recipe.shell_class, recipe.inner_class, recipe.interactive_class, ...extra);
}
