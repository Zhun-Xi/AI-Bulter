import type { Ref } from "react";

/** 把一个 DOM 节点同时写入多个 ref（对象 ref 或回调 ref）。 */
export function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) {
    return;
  }
  if (typeof ref === "function") {
    ref(value);
    return;
  }
  (ref as { current: T | null }).current = value;
}

/** 生成一个把节点转发给所有子 ref 的回调 ref。 */
export function composeRefs<T>(
  ...refs: Array<Ref<T> | undefined>
): (value: T | null) => void {
  return (value) => {
    for (const ref of refs) {
      assignRef(ref, value);
    }
  };
}
