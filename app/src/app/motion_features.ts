/**
 * motion 的完整特性包。
 *
 * 单独成文件是为了让 Vite 能把它切成异步 chunk：
 * LazyMotion 只在首次用到动画时才加载它，首屏不受 50KB 影响。
 */
export { domMax as default } from "motion/react";
