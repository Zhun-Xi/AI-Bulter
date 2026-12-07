import * as SwitchPrimitive from "@radix-ui/react-switch";
import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        // touch-target：开关本身只有 36×20，触控时居中垫出 44×44 热区。
        "touch-target inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-line-strong bg-hover transition-colors duration-150",
        "motion-reduce:transition-none",
        // 打开态用深色而非品牌色：全站强调色收敛为中性。
        "data-[state=checked]:border-fg data-[state=checked]:bg-fg",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "block size-4 rounded-full bg-white",
          // 拇指位移走同一条缓动，弹到位而不是机械线性。
          "transition-transform duration-150 ease-[var(--ease-out-soft)] motion-reduce:transition-none",
          "translate-x-0.5 data-[state=checked]:translate-x-[18px]",
        )}
      />
    </SwitchPrimitive.Root>
  );
}
