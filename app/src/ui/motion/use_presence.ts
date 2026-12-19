import { useEffect, useRef, useState } from "react";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";

/**
 * 浮层开合的公共状态：受控/非受控、Esc 关闭、接入 Android 返回键栈。
 *
 * 每一层浮层（弹窗、矮抽屉、菜单、下拉）都登记进同一个返回栈，
 * 按返回键时只关最上面那层。
 */
export function useOverlayState(options: {
  open?: boolean;
  default_open?: boolean;
  on_open_change?: (open: boolean) => void;
  /** 按 Esc 是否关闭；默认关闭。 */
  close_on_escape?: boolean;
}) {
  const {
    open,
    default_open = false,
    on_open_change,
    close_on_escape = true,
  } = options;
  const [is_internal_open, setInternalOpen] = useState(default_open);
  const is_open = open ?? is_internal_open;
  const is_open_ref = useRef(is_open);
  is_open_ref.current = is_open;

  function setOpen(next: boolean): void {
    setInternalOpen(next);
    on_open_change?.(next);
  }

  useBackDismiss(is_open, () => setOpen(false));

  useEffect(() => {
    if (!is_open || !close_on_escape) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        // 捕获阶段吃掉：这一层浮层只关自己，不把 Esc 交给外层弹窗。
        event.stopPropagation();
        setOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [is_open, close_on_escape]);

  return { is_open, setOpen, is_open_ref };
}
