/**
 * 系统是否要求减少动态效果。
 *
 * 只读一次并缓存：全站所有动效在「是否做动画」这个判断上应当完全一致，
 * 否则会出现「按钮不缩放但弹窗还在滑」的割裂感。
 */
let cached: boolean | null = null;

export function prefersReducedMotion(): boolean {
  if (cached !== null) {
    return cached;
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    cached = false;
    return cached;
  }
  cached = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return cached;
}

/** 调试与测试用：强制指定「减少动态效果」的取值（传 null 还原为读系统设置）。 */
export function overrideReducedMotion(value: boolean | null): void {
  cached = value;
}
