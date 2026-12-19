import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { normalize_math_delimiters } from "@/shared/lib/markdown_math";
import { cn } from "@/shared/lib/cn";

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

export interface MarkdownContentProps {
  content: string;
  /** 流式生成中：新块淡入并带光标；不做任何高度动画（会与自动贴底抢时序）。 */
  is_streaming?: boolean;
}

/** 助手消息的 Markdown 渲染：GFM 表格、数学公式与代码块。 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  is_streaming = false,
}: MarkdownContentProps) {
  return (
    <div className={cn("markdown-content", is_streaming && "markdown-content-streaming")}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
      >
        {normalize_math_delimiters(content)}
      </ReactMarkdown>
    </div>
  );
});
