import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import {
  applyThemeToDocument,
  persistTheme,
  readStoredTheme,
  type ThemeId,
} from "./themes";

interface ThemeContextValue {
  theme: ThemeId;
  setTheme: (theme: ThemeId) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function supportsViewTransition(): boolean {
  return typeof document.startViewTransition === "function";
}

/**
 * 外观主题的唯一入口。
 *
 * 切换时用 View Transition 做整屏交叉淡入：背景从一套渐变直接跳到另一套会
 * 很生硬，交叉淡入让「换肤」变成一次平滑过渡。不支持或用户要求减少动效时
 * 退化为直接切换，无副作用。
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeId>(readStoredTheme);
  const is_first_run = useRef(true);

  // 主题写在 html 上、而 html 不在 React 树里：必须在浏览器绘制前落下去，
  // 否则首帧会用默认配色闪一下。
  useLayoutEffect(() => {
    if (is_first_run.current) {
      is_first_run.current = false;
      applyThemeToDocument(theme);
    }
  }, [theme]);

  const setTheme = useCallback(
    (next: ThemeId) => {
      if (next === theme) {
        return;
      }
      const commit = (): void => {
        flushSync(() => setThemeState(next));
        applyThemeToDocument(next);
      };
      if (supportsViewTransition() && !prefersReducedMotion()) {
        document.startViewTransition(commit);
      } else {
        commit();
      }
      persistTheme(next);
    },
    [theme],
  );

  const value = useMemo(() => ({ theme, setTheme }), [theme, setTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) {
    throw new Error("useTheme 必须在 ThemeProvider 内使用");
  }
  return value;
}

export type { ThemeId };
