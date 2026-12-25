import { create } from "zustand";

const STORAGE_KEY = "ai-bulter:new-session-draft:v1";

function readDraft(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function persistDraft(value: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // 隐私模式等场景下写入失败时，仅保留内存中的草稿。
  }
}

interface ComposeDraftState {
  draft_text: string;
  /** 新会话页的输入模式：普通会话 / 临时会话。 */
  draft_mode: "normal" | "temp";
  /** 用户显式点了「新建会话」：下一次在首页/历史层发送强制新建，不受 20 分钟防抖复用影响。 */
  new_session_requested: boolean;
  setDraftText: (text: string) => void;
  clearDraft: () => void;
  setDraftMode: (mode: "normal" | "temp") => void;
  resetDraftMode: () => void;
  requestNewSession: () => void;
  clearNewSessionRequest: () => void;
}

/** 新会话页的草稿：离开页面后仍保留，下次回到新会话页继续编辑。 */
export const useComposeDraftStore = create<ComposeDraftState>()((set, get) => ({
  draft_text: readDraft(),
  draft_mode: "normal",
  new_session_requested: false,
  setDraftText: (draft_text) => {
    persistDraft(draft_text);
    set({ draft_text });
  },
  clearDraft: () => {
    persistDraft("");
    set({ draft_text: "" });
  },
  setDraftMode: (draft_mode) => {
    set({ draft_mode });
  },
  resetDraftMode: () => {
    set({ draft_mode: "normal" });
  },
  requestNewSession: () => {
    set({ new_session_requested: true });
  },
  clearNewSessionRequest: () => {
    if (get().new_session_requested) {
      set({ new_session_requested: false });
    }
  },
}));
