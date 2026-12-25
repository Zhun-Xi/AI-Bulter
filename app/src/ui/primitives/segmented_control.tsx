import { PillTrack } from "./pill_track";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  aria_label: string;
  size?: "sm" | "md";
  /** 允许长文案在窄屏上自然折成两行，避免截断。 */
  multiline?: boolean;
  /** 兼容旧调用；PillTrack 始终通过拖动搓选切换，不再做横向滚动。 */
  scrollable?: boolean;
  className?: string;
}

/**
 * 页面内分段选择器的稳定导出名：内部已切换为唯一 `PillTrack`（surface 变体），
 * 与底栏共享同一套按住回弹、拖动搓选与速度吸附手感。
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  aria_label,
  size = "md",
  multiline = false,
  className,
}: SegmentedControlProps<T>) {
  return (
    <PillTrack
      variant="surface"
      size={size}
      multiline={multiline}
      items={options}
      value={value}
      onChange={onChange}
      aria_label={aria_label}
      className={className}
    />
  );
}
