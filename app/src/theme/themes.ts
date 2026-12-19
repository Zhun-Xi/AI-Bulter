/**
 * 三套外观主题。
 *
 * 后端没有任何外观字段（已核实：12 个迁移、66 条命令里没有 theme/appearance），
 * 所以主题是纯前端状态：挂到 `html` 的 `data-theme` 上，由 CSS 变量驱动，
 * 持久化在 localStorage。
 */

export type ThemeId = "orange-blue" | "pink-blue" | "pure-white";

export interface ThemeMeta {
  id: ThemeId;
  label: string;
  description: string;
  /** 预览卡用的三段色：与 CSS 里的渐变保持一致。 */
  preview: [string, string, string];
}

export const THEMES: ThemeMeta[] = [
  {
    id: "orange-blue",
    label: "橙蓝",
    description: "上蓝下橙的暖调渐变",
    preview: ["#c4d9f7", "#e9eff9", "#f6d0a6"],
  },
  {
    id: "pink-blue",
    label: "粉蓝",
    description: "上蓝下粉的柔和渐变",
    preview: ["#c8daf7", "#f1e8f6", "#f7c4d8"],
  },
  {
    id: "pure-white",
    label: "纯白",
    description: "不带渐变的浅灰底",
    preview: ["#f5f6f8", "#f5f6f8", "#f5f6f8"],
  },
];

export const DEFAULT_THEME: ThemeId = "orange-blue";

const STORAGE_KEY = "ai-bulter:theme";

function isThemeId(value: string | null): value is ThemeId {
  return value !== null && THEMES.some((theme) => theme.id === value);
}

/** 读持久化的主题；读不到或值非法时回落到默认。 */
export function readStoredTheme(): ThemeId {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isThemeId(stored)) {
      return stored;
    }
  } catch {
    // 隐私模式等场景读不到 localStorage：用默认值即可。
  }
  return DEFAULT_THEME;
}

export function persistTheme(theme: ThemeId): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // 写不进去就只当本次会话有效。
  }
}

/**
 * 把主题写到 `html` 上。
 *
 * 写在 `<html>` 而不是根组件上：背景层、浮层（portal 到 body）都要读同一份变量，
 * 它们不在根组件的子树里。
 */
export function applyThemeToDocument(theme: ThemeId): void {
  document.documentElement.dataset.theme = theme;
}
