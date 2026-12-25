import { Search } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { TextInput } from "./input";

export interface SearchFieldProps {
  value: string;
  onChange: (value: string) => void;
  aria_label: string;
  placeholder?: string;
  className?: string;
}

/**
 * 统一搜索输入：filled 输入框 + 左侧搜索图标。
 *
 * 视觉与 `TextInput variant="filled"` 完全一致（44px 高、11px 圆角、4.5% 前景底、
 * 2px 聚焦光环）；页面与侧栏不再各自手写 `<input type="search">`。
 */
export function SearchField({
  value,
  onChange,
  aria_label,
  placeholder,
  className,
}: SearchFieldProps) {
  return (
    <div className={cn("relative", className)}>
      <Search
        size={14}
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
        aria-hidden="true"
      />
      <TextInput
        type="search"
        variant="filled"
        value={value}
        aria-label={aria_label}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="pl-9"
      />
    </div>
  );
}
