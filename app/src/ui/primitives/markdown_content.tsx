import { memo, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { normalize_math_delimiters } from "@/shared/lib/markdown_math";
import { cn } from "@/shared/lib/cn";

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];
const STREAM_THROTTLE_MS = 40;
const REFERENCE_LINK_OR_FOOTNOTE = /^\s*\[[^\]]+\]:\s/m;

export interface MarkdownContentProps {
  content: string;
  /** 流式生成中：节流合并解析 + 缓存已闭合历史段落，并带光标与新块淡入。 */
  is_streaming?: boolean;
}

function useThrottledStreamingContent(content: string, is_streaming: boolean): string {
  const [throttled, setThrottled] = useState(content);
  const last_commit_ref = useRef(0);
  const timer_ref = useRef<number | null>(null);
  const latest_ref = useRef(content);
  latest_ref.current = content;

  useEffect(() => {
    if (!is_streaming) {
      if (timer_ref.current !== null) {
        window.clearTimeout(timer_ref.current);
        timer_ref.current = null;
      }
      setThrottled(content);
      return;
    }

    const now = performance.now();
    const elapsed = now - last_commit_ref.current;
    if (elapsed >= STREAM_THROTTLE_MS) {
      if (timer_ref.current !== null) {
        window.clearTimeout(timer_ref.current);
        timer_ref.current = null;
      }
      last_commit_ref.current = now;
      setThrottled(content);
      return;
    }

    if (timer_ref.current === null) {
      timer_ref.current = window.setTimeout(() => {
        timer_ref.current = null;
        last_commit_ref.current = performance.now();
        setThrottled(latest_ref.current);
      }, STREAM_THROTTLE_MS - elapsed);
    }
  }, [content, is_streaming]);

  useEffect(() => {
    return () => {
      if (timer_ref.current !== null) {
        window.clearTimeout(timer_ref.current);
      }
    };
  }, []);

  return is_streaming ? throttled : content;
}

/**
 * 在安全的空行边界切分已闭合的 Markdown 前缀与正在流式追加的尾部：
 * - 不在未闭合的代码围栏（``` / ~~~）或块级公式（$$）内切分；
 * - 若全文包含引用式链接/脚注定义，放弃切分以保证引用完整解析。
 */
function splitStableMarkdown(text: string): [string, string] {
  if (!text.includes("\n\n") || REFERENCE_LINK_OR_FOOTNOTE.test(text)) {
    return ["", text];
  }
  const lines = text.split("\n");
  let offset = 0;
  let in_fence: string | null = null;
  let in_math = false;
  let last_safe_split = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      const marker = trimmed.slice(0, 3);
      if (in_fence === null) {
        in_fence = marker;
      } else if (in_fence === marker) {
        in_fence = null;
      }
    } else if (in_fence === null) {
      const math_matches = line.match(/\$\$/g);
      if (math_matches && math_matches.length % 2 === 1) {
        in_math = !in_math;
      }
    }

    const line_end = offset + line.length;
    if (!in_fence && !in_math && line.trim() === "" && i > 0 && i < lines.length - 1) {
      last_safe_split = line_end + 1;
    }
    offset = line_end + 1;
  }

  if (last_safe_split <= 0 || last_safe_split >= text.length) {
    return ["", text];
  }
  return [text.slice(0, last_safe_split), text.slice(last_safe_split)];
}

const MarkdownChunk = memo(function MarkdownChunk({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
    >
      {normalize_math_delimiters(content)}
    </ReactMarkdown>
  );
});

/** 助手消息的 Markdown 渲染：GFM 表格、数学公式与代码块。 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  is_streaming = false,
}: MarkdownContentProps) {
  const rendered = useThrottledStreamingContent(content, is_streaming);

  if (!is_streaming) {
    return (
      <div className="markdown-content">
        <MarkdownChunk content={rendered} />
      </div>
    );
  }

  const [stable_prefix, active_tail] = splitStableMarkdown(rendered);
  if (!stable_prefix) {
    return (
      <div className={cn("markdown-content", "markdown-content-streaming")}>
        <MarkdownChunk content={active_tail} />
      </div>
    );
  }

  return (
    <div className="markdown-content">
      <div className="markdown-content-stable">
        <MarkdownChunk content={stable_prefix} />
      </div>
      <div className="markdown-content-streaming markdown-content-streaming-tail">
        <MarkdownChunk content={active_tail} />
      </div>
    </div>
  );
});
