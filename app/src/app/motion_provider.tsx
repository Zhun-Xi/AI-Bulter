import { LazyMotion } from "motion/react";
import type { ReactNode } from "react";

/**
 * 动效运行时入口。
 *
 * 用 LazyMotion 把完整特性包（约 50KB gzip）放到异步 chunk：
 * 用户真正看到第一个动画时才加载，首屏与冷启动不受影响。
 * 子组件需用 `m.div` 而不是 `motion.div`，否则会绕过懒加载。
 */
export function MotionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion
      features={() => import("./motion_features").then((module) => module.default)}
      strict
    >
      {children}
    </LazyMotion>
  );
}
