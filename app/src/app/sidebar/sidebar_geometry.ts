/**
 * 侧栏横向几何的唯一来源。
 *
 * 外层滚动区 / 固定区统一 8px 槽（`SIDEBAR_GUTTER_X`），行内容再内收 10px
 * （`SIDEBAR_ROW_X`）：底板、输入框和悬浮背景贴 8px 外槽；
 * 行文字、行首图标与行尾控件都对齐到距侧栏两侧 18px 的同一条线。
 *
 * 行尾的「…」按钮叠在同一 18px 线上（absolute overlay），不再以隐藏占位撑开
 * 时间与计数，否则非悬停时它们会被白白推左 28px。
 */
export const SIDEBAR_GUTTER_X = "px-2";
export const SIDEBAR_ROW_X = "px-2.5";
/** 没有外层容器与底板的顶层行（品牌行）：8px 槽 + 10px 行内 = 18px。 */
export const SIDEBAR_TOP_ROW_X = "px-4.5";
