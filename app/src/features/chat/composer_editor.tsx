import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { cn } from "@/shared/lib/cn";

export type EditorSegment =
  | { type: "text"; text: string }
  | { type: "mention"; attachment_id: string; label: string };

export interface EditorDocument {
  segments: EditorSegment[];
  /** 与 DOM 中可见文本完全一致（提及渲染为 `@文件名` ），用于展示、飞行与发送。 */
  text: string;
}

export interface ComposerEditorHandle {
  focus: () => void;
  focus_end: () => void;
  get_document: () => EditorDocument;
  reset_document: (document: EditorDocument, notify?: boolean) => void;
  reset_plain_text: (text: string, notify?: boolean) => void;
  insert_mention: (attachment_id: string, label: string) => void;
  remove_mentions: (attachment_id: string) => void;
}

export interface ComposerEditorProps {
  placeholder: string;
  aria_label: string;
  on_change: (text: string) => void;
  on_send: () => void;
  /** 返回 true 表示剪贴板内容已被当作附件消费，不再插入文本。 */
  on_paste_files: (files: File[]) => boolean;
  className?: string;
}

const MENTION_SELECTOR = "[data-mention-id]";

function is_mention(node: Node | null | undefined): node is HTMLSpanElement {
  return Boolean(
    node &&
      node.nodeType === Node.ELEMENT_NODE &&
      (node as HTMLElement).matches(MENTION_SELECTOR),
  );
}

function create_mention_span(attachment_id: string, label: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.dataset.mentionId = attachment_id;
  span.dataset.mentionLabel = label;
  span.setAttribute("contenteditable", "false");
  span.className = "composer-mention";
  span.textContent = `@${label}`;
  return span;
}

function is_block_element(node: Node): node is HTMLElement {
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return false;
  }
  const tag = (node as HTMLElement).tagName;
  return tag === "DIV" || tag === "P" || tag === "LI";
}

/**
 * 把 contenteditable 的 DOM 还原为「纯文本 + 提及 token」。
 * 只承认我们自己插入的 mention span；其余元素只取文本，不支持富文本格式。
 */
function read_segments(root: HTMLElement): EditorSegment[] {
  const segments: EditorSegment[] = [];
  let pending_text = "";

  function flush_text(): void {
    if (pending_text) {
      segments.push({ type: "text", text: pending_text });
      pending_text = "";
    }
  }

  function walk(node: Node, inside_block: boolean): void {
    if (node.nodeType === Node.TEXT_NODE) {
      pending_text += (node.nodeValue ?? "").replace(/\u00a0/g, " ");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }
    const element = node as HTMLElement;
    if (element.matches(MENTION_SELECTOR)) {
      flush_text();
      const attachment_id = element.dataset.mentionId ?? "";
      const label = element.dataset.mentionLabel ?? (element.textContent ?? "").replace(/^@/, "");
      if (attachment_id) {
        segments.push({ type: "mention", attachment_id, label });
      } else {
        pending_text += `@${label}`;
      }
      return;
    }
    if (element.tagName === "BR") {
      pending_text += "\n";
      return;
    }
    const block = is_block_element(element);
    if (block) {
      flush_text();
    }
    if (block && !inside_block && segments.length > 0) {
      // 浏览器默认 Enter 偶尔会造出 div；保留换行语义。
      const last = segments[segments.length - 1];
      if (last.type === "mention" || (last.type === "text" && !last.text.endsWith("\n"))) {
        pending_text += "\n";
      }
    }
    for (const child of Array.from(element.childNodes)) {
      walk(child, inside_block || (block && node !== root));
    }
    if (block && node !== root && element.nextSibling) {
      pending_text += "\n";
    }
    if (block && node !== root) {
      flush_text();
    }
  }

  for (const child of Array.from(root.childNodes)) {
    walk(child, false);
  }
  flush_text();
  // 合并相邻文本段，保证 reset 后结构稳定。
  const merged: EditorSegment[] = [];
  for (const segment of segments) {
    if (segment.type === "text" && segment.text === "") {
      continue;
    }
    const previous = merged[merged.length - 1];
    if (segment.type === "text" && previous?.type === "text") {
      previous.text += segment.text;
    } else {
      merged.push(segment.type === "text" ? { ...segment } : segment);
    }
  }
  return merged;
}

function segments_to_text(segments: readonly EditorSegment[]): string {
  return segments
    .map((segment) => (segment.type === "text" ? segment.text : `@${segment.label}`))
    .join("");
}

function doc_from_root(root: HTMLElement): EditorDocument {
  const segments = read_segments(root);
  return { segments, text: segments_to_text(segments) };
}

function empty_document(): EditorDocument {
  return { segments: [], text: "" };
}

/**
 * 对话输入框的富文本编辑区。
 *
 * 设计取舍：DOM 是编辑态的唯一事实来源（非受控），React 只在发送/失败回填时
 * 通过 ref 重置内容。这样中文输入法、原生选区与光标不会被受控更新打断；
 * 提及是 `contenteditable=false` 的原子 span，序列化时还原成 `@文件名`。
 */
export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(
    { placeholder, aria_label, on_change, on_send, on_paste_files, className },
    ref,
  ) {
    const root_ref = useRef<HTMLDivElement | null>(null);
    const saved_range_ref = useRef<Range | null>(null);
    const composing_ref = useRef(false);
    const last_document_ref = useRef<EditorDocument>(empty_document());

    function sync_from_dom(notify = true): EditorDocument {
      const root = root_ref.current;
      if (!root) {
        return empty_document();
      }
      const document_snapshot = doc_from_root(root);
      last_document_ref.current = document_snapshot;
      root.dataset.empty = document_snapshot.text.length === 0 ? "true" : "false";
      if (notify) {
        on_change(document_snapshot.text);
      }
      return document_snapshot;
    }

    function save_selection(): void {
      const root = root_ref.current;
      const selection = window.getSelection();
      if (!root || !selection || selection.rangeCount === 0) {
        return;
      }
      const range = selection.getRangeAt(0);
      if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
        saved_range_ref.current = range.cloneRange();
      }
    }

    function range_at_end(): Range | null {
      const root = root_ref.current;
      if (!root) {
        return null;
      }
      const range = document.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
      return range;
    }

    function apply_range(range: Range): void {
      const selection = window.getSelection();
      if (!selection) {
        return;
      }
      selection.removeAllRanges();
      selection.addRange(range);
      saved_range_ref.current = range.cloneRange();
    }

    function selection_inside(): Range | null {
      const root = root_ref.current;
      const selection = window.getSelection();
      if (!root || !selection || selection.rangeCount === 0) {
        return null;
      }
      const range = selection.getRangeAt(0);
      if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
        return range;
      }
      return null;
    }

    useEffect(() => {
      function handleSelectionChange(): void {
        const root = root_ref.current;
        const selection = window.getSelection();
        if (!root || !selection || selection.rangeCount === 0) {
          return;
        }
        const range = selection.getRangeAt(0);
        if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
          saved_range_ref.current = range.cloneRange();
        }
      }
      document.addEventListener("selectionchange", handleSelectionChange);
      return () => document.removeEventListener("selectionchange", handleSelectionChange);
    }, []);

    useImperativeHandle(ref, () => ({
      focus() {
        root_ref.current?.focus({ preventScroll: true });
      },
      focus_end() {
        const root = root_ref.current;
        if (!root) {
          return;
        }
        root.focus({ preventScroll: true });
        const range = range_at_end();
        if (range) {
          apply_range(range);
        }
      },
      get_document() {
        return doc_from_root(root_ref.current ?? document.createElement("div"));
      },
      reset_document(document_snapshot, notify = true) {
        const root = root_ref.current;
        if (!root) {
          return;
        }
        const fragment = document.createDocumentFragment();
        for (const segment of document_snapshot.segments) {
          if (segment.type === "text") {
            fragment.appendChild(document.createTextNode(segment.text));
          } else {
            fragment.appendChild(create_mention_span(segment.attachment_id, segment.label));
          }
        }
        root.replaceChildren(fragment);
        saved_range_ref.current = null;
        sync_from_dom(notify);
      },
      reset_plain_text(text, notify = true) {
        const root = root_ref.current;
        if (!root) {
          return;
        }
        root.replaceChildren(text ? document.createTextNode(text) : document.createDocumentFragment());
        saved_range_ref.current = null;
        sync_from_dom(notify);
      },
      insert_mention(attachment_id, label) {
        const root = root_ref.current;
        if (!root) {
          return;
        }
        root.focus({ preventScroll: true });
        let range = saved_range_ref.current;
        if (
          !range ||
          !root.contains(range.startContainer) ||
          !root.contains(range.endContainer)
        ) {
          range = range_at_end();
        }
        range = range?.cloneRange() ?? null;
        if (!range) {
          return;
        }
        if (!range.collapsed) {
          range.deleteContents();
        }
        let prefix = "";
        let trailing_text = " ";
        try {
          const before = range.cloneRange();
          before.selectNodeContents(root);
          before.setEnd(range.startContainer, range.startOffset);
          const preceding = before.toString();
          if (preceding && !/\s$/.test(preceding)) {
            prefix = " ";
          }
          const after = range.cloneRange();
          after.selectNodeContents(root);
          after.setStart(range.endContainer, range.endOffset);
          const following = after.toString();
          // 光标后面已经紧跟空白时不重复补空格，避免出现双空格。
          if (/^\s/.test(following)) {
            trailing_text = "";
          }
        } catch {
          prefix = "";
        }
        const span = create_mention_span(attachment_id, label);
        const trailing = trailing_text ? document.createTextNode(trailing_text) : null;
        const fragment = document.createDocumentFragment();
        if (prefix) {
          fragment.appendChild(document.createTextNode(prefix));
        }
        fragment.appendChild(span);
        if (trailing) {
          fragment.appendChild(trailing);
        }
        range.insertNode(fragment);
        const next = document.createRange();
        if (trailing) {
          next.setStartAfter(trailing);
        } else {
          next.setStartAfter(span);
        }
        next.collapse(true);
        apply_range(next);
        sync_from_dom();
      },
      remove_mentions(attachment_id) {
        const root = root_ref.current;
        if (!root) {
          return;
        }
        const nodes = Array.from(root.querySelectorAll<HTMLElement>(MENTION_SELECTOR)).filter(
          (element) => element.dataset.mentionId === attachment_id,
        );
        if (nodes.length === 0) {
          return;
        }
        for (const node of nodes) {
          node.remove();
        }
        sync_from_dom();
      },
    }));

    function node_immediately_before_caret(range: Range): Node | null {
      const root = root_ref.current;
      if (!root) {
        return null;
      }
      const container = range.startContainer;
      const offset = range.startOffset;
      if (container.nodeType === Node.TEXT_NODE) {
        if (offset > 0) {
          return null;
        }
        let candidate = container.previousSibling;
        while (candidate && candidate.nodeType === Node.TEXT_NODE && !(candidate.nodeValue ?? "")) {
          candidate = candidate.previousSibling;
        }
        return candidate;
      }
      if (container === root || container.nodeType === Node.ELEMENT_NODE) {
        let index = offset - 1;
        let candidate = container.childNodes[index] ?? null;
        while (candidate && candidate.nodeType === Node.TEXT_NODE && !(candidate.nodeValue ?? "")) {
          index -= 1;
          candidate = container.childNodes[index] ?? null;
        }
        return candidate;
      }
      return null;
    }

    function node_immediately_after_caret(range: Range): Node | null {
      const root = root_ref.current;
      if (!root) {
        return null;
      }
      const container = range.startContainer;
      const offset = range.startOffset;
      if (container.nodeType === Node.TEXT_NODE) {
        if (offset < (container.nodeValue ?? "").length) {
          return null;
        }
        let candidate = container.nextSibling;
        while (candidate && candidate.nodeType === Node.TEXT_NODE && !(candidate.nodeValue ?? "")) {
          candidate = candidate.nextSibling;
        }
        return candidate;
      }
      if (container === root || container.nodeType === Node.ELEMENT_NODE) {
        let index = offset;
        let candidate = container.childNodes[index] ?? null;
        while (candidate && candidate.nodeType === Node.TEXT_NODE && !(candidate.nodeValue ?? "")) {
          index += 1;
          candidate = container.childNodes[index] ?? null;
        }
        return candidate;
      }
      return null;
    }

    function delete_mention_node(mention: HTMLElement, direction: "backward" | "forward"): void {
      const root = root_ref.current;
      const parent = mention.parentNode;
      if (!root || !parent) {
        return;
      }
      const next_sibling = mention.nextSibling;
      mention.remove();
      const range = document.createRange();
      if (next_sibling && next_sibling.parentNode === parent) {
        range.setStartBefore(next_sibling);
      } else {
        range.selectNodeContents(parent);
        range.collapse(false);
      }
      range.collapse(true);
      apply_range(range);
      if (direction === "backward") {
        // 提及后的占位空格一起收掉，避免连续删除时多按一次。
        if (
          next_sibling &&
          next_sibling.nodeType === Node.TEXT_NODE &&
          (next_sibling.nodeValue ?? "").startsWith(" ")
        ) {
          next_sibling.nodeValue = (next_sibling.nodeValue ?? "").slice(1);
        }
      }
      sync_from_dom();
    }

    function handle_key_down(event: KeyboardEvent<HTMLDivElement>): void {
      if (event.nativeEvent.isComposing || composing_ref.current || event.keyCode === 229) {
        return;
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        on_send();
        return;
      }
      if (event.key === "Enter" && event.shiftKey) {
        event.preventDefault();
        const inserted = document.execCommand("insertLineBreak");
        if (!inserted) {
          const range = selection_inside();
          if (range) {
            range.deleteContents();
            const br = document.createElement("br");
            range.insertNode(br);
            const after = document.createRange();
            after.setStartAfter(br);
            after.collapse(true);
            apply_range(after);
          }
        }
        save_selection();
        sync_from_dom();
        return;
      }
      if (event.key === "Backspace" || event.key === "Delete") {
        const range = selection_inside();
        if (!range || !range.collapsed) {
          return;
        }
        if (event.key === "Backspace") {
          const candidate = node_immediately_before_caret(range);
          if (is_mention(candidate)) {
            event.preventDefault();
            delete_mention_node(candidate, "backward");
          }
          return;
        }
        const candidate = node_immediately_after_caret(range);
        if (is_mention(candidate)) {
          event.preventDefault();
          delete_mention_node(candidate, "forward");
        }
      }
    }

    function handle_paste(event: ClipboardEvent<HTMLDivElement>): void {
      const data = event.clipboardData;
      if (!data) {
        return;
      }
      const files: File[] = [];
      for (const item of Array.from(data.items ?? [])) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) {
            files.push(file);
          }
        }
      }
      if (files.length === 0) {
        for (const file of Array.from(data.files ?? [])) {
          files.push(file);
        }
      }
      if (files.length > 0) {
        event.preventDefault();
        on_paste_files(files);
        return;
      }
      const text = data.getData("text/plain");
      if (!text) {
        return;
      }
      event.preventDefault();
      const normalized = text.replace(/\r\n?/g, "\n");
      const inserted = document.execCommand("insertText", false, normalized);
      if (!inserted) {
        const range = selection_inside();
        if (range) {
          range.deleteContents();
          const text_node = document.createTextNode(normalized);
          range.insertNode(text_node);
          const after = document.createRange();
          after.setStartAfter(text_node);
          after.collapse(true);
          apply_range(after);
        }
      }
      save_selection();
      sync_from_dom();
    }

    return (
      <div
        ref={root_ref}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={aria_label}
        data-placeholder={placeholder}
        data-empty="true"
        spellCheck={false}
        className={cn("composer-editor", className)}
        onInput={() => {
          if (composing_ref.current) {
            return;
          }
          save_selection();
          sync_from_dom();
        }}
        onKeyDown={handle_key_down}
        onKeyUp={save_selection}
        onMouseUp={save_selection}
        onPaste={handle_paste}
        onCompositionStart={() => {
          composing_ref.current = true;
        }}
        onCompositionEnd={() => {
          composing_ref.current = false;
          save_selection();
          sync_from_dom();
        }}
      />
    );
  },
);
