import { useMemo } from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { normalize_math_delimiters } from "@/shared/lib/markdown_math";
import { cn } from "@/shared/lib/cn";

export interface MarkdownContentProps {
  content: string;
  className?: string;
  /** 流式生成时在最后一个块末尾显示光标。 */
  is_streaming?: boolean;
}

/**
 * 助手消息的 Markdown 渲染。
 *
 * 直接以 React 组件树输出，不使用 innerHTML，流式增量每次重渲染即可逐段生效；
 * 公式由 remark-math 解析、KaTeX 同步渲染，行内与块级都支持。
 */
export function MarkdownContent({
  content,
  className,
  is_streaming = false,
}: MarkdownContentProps) {
  const normalized = useMemo(() => normalize_math_delimiters(content), [content]);

  return (
    <div
      className={cn(
        "markdown-content break-words",
        is_streaming && "markdown-content-streaming",
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: false }]]}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
}
