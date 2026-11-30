/**
 * 把模型常用的 LaTeX 定界符统一成 Markdown 数学语法。
 *
 * 模型经常输出 `\[ ... \]`（块级）与 `\( ... \)`（行内），
 * 而 remark-math 只认 `$$...$$` 与 `$...$`，因此渲染前做一次归一化。
 * 代码块与行内代码保持原样，避免把示例里的定界符也改掉。
 */

const FENCED_BLOCK_PATTERN = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
const INLINE_CODE_PATTERN = /(`+[^`]*?`+)/g;

function replace_math_delimiters(text: string): string {
  return (
    text
      // 单行块级公式：整行只有 $$...$$ 时补换行。
      // remark-math 的 mathFlow 要求开标记独占一行，否则 `$$x$$` 会被解析成
      // 行内数学（不居中、不占块）。必须在其它定界符转换之前处理，
      // 否则下面新增的 `$...$` 会打乱配对。
      .replace(/^[ \t]*\$\$([^\n]+?)\$\$[ \t]*$/gm, (_, body: string) => `\n$$\n${body.trim()}\n$$\n`)
      // 块级：\[ ... \] → $$ ... $$（独占多行，避免和相邻正文挤在一起）。
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, body: string) => `\n$$\n${body.trim()}\n$$\n`)
      // 行内：\( ... \) → $...$；去掉首尾空格，满足 $ 后不能直接跟空白的语法要求。
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, body: string) => `$${body.trim()}$`)
  );
}

function normalize_text(text: string): string {
  return text
    .split(INLINE_CODE_PATTERN)
    .map((chunk, index) => (index % 2 === 1 ? chunk : replace_math_delimiters(chunk)))
    .join("");
}

export function normalize_math_delimiters(content: string): string {
  return content
    .split(FENCED_BLOCK_PATTERN)
    .map((chunk, index) => (index % 2 === 1 ? chunk : normalize_text(chunk)))
    .join("");
}
