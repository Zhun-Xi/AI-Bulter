import { useSyncExternalStore } from "react";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import {
  attachments_match,
  type FlightAttachment,
  type FlightPoint,
} from "./message_flight_math";

export type { FlightAttachment, FlightPoint, FlightRect } from "./message_flight_math";

export interface MessageFlightSource {
  /** 文本气泡左上角在视口中的起点；没有文字时为 null。 */
  text: FlightPoint | null;
  /** 每个附件 chip 左上角在视口中的起点，按附件顺序。 */
  attachments: FlightPoint[];
}

export interface MessageFlight {
  id: string;
  /** 发送时所在会话；首页新会话为 null，由目标节点认领时补上。 */
  conversation_id: string | null;
  content: string;
  attachments: FlightAttachment[];
  source: MessageFlightSource;
  /** 发送时刻（Date.now），用于过滤同内容的旧节点。 */
  started_at: number;
  /** 发送前已存在的用户节点 id，避免同内容旧消息误认领。 */
  baseline_ids: ReadonlySet<string>;
  /** 认领到的目标用户节点 id（`variant === "sent"` 时由用户节点认领写入）。 */
  target_node_id: string | null;
  /** `variant === "pending"` 时唯一允许认领的队列项 id。 */
  target_pending_id: string | null;
  /** sent：普通发送飞入正式用户气泡；pending：加入队列飞入「待发送」气泡。 */
  variant: "sent" | "pending";
  phase: "waiting" | "flying";
}

export interface StartMessageFlightInput {
  conversation_id: string | null;
  content: string;
  attachments: FlightAttachment[];
  source: MessageFlightSource;
  baseline_ids: Iterable<string>;
  variant?: "sent" | "pending";
  target_pending_id?: string | null;
}

export interface ClaimMessageFlightInput {
  node_id: string;
  conversation_id: string | null;
  content: string;
  attachments: FlightAttachment[];
  created_at: number;
}

/** 允许的时钟偏差：本机后端与前端同一时钟，留 2s 余量。 */
const CLAIM_TIME_TOLERANCE_MS = 2000;

type Listener = () => void;

let current_flight: MessageFlight | null = null;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribe_message_flight(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function get_message_flight_snapshot(): MessageFlight | null {
  return current_flight;
}

export function useMessageFlight(): MessageFlight | null {
  return useSyncExternalStore(
    subscribe_message_flight,
    get_message_flight_snapshot,
    () => null,
  );
}

export function start_message_flight(input: StartMessageFlightInput): string | null {
  if (prefersReducedMotion()) {
    return null;
  }
  const content = input.content.trim();
  if (!content && input.attachments.length === 0) {
    return null;
  }
  const id = `flight_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  current_flight = {
    id,
    conversation_id: input.conversation_id,
    content,
    attachments: [...input.attachments],
    source: {
      text: input.source.text,
      attachments: [...input.source.attachments],
    },
    started_at: Date.now(),
    baseline_ids: new Set(input.baseline_ids),
    target_node_id: null,
    target_pending_id: input.target_pending_id ?? null,
    variant: input.variant ?? "sent",
    phase: "waiting",
  };
  emit();
  return id;
}

/**
 * 新用户节点出现时尝试认领当前普通发送飞行（variant 为 "sent"）。
 *
 * 幂等：同一节点重复调用（StrictMode 双挂载 / 快照刷新）返回 true 且不重复触发。
 * 旧节点（发送前已存在、或创建时间早于发送时刻）不会被误认领。
 */
export function claim_message_flight(input: ClaimMessageFlightInput): boolean {
  return claim_flight(input, "sent");
}

/** 「待发送」气泡挂载时认领入队飞行（variant 为 "pending"，仅允许指定队列项认领）。 */
export function claim_pending_message_flight(input: ClaimMessageFlightInput): boolean {
  return claim_flight(input, "pending");
}

function claim_flight(
  input: ClaimMessageFlightInput,
  expected_variant: "sent" | "pending",
): boolean {
  const flight = current_flight;
  if (!flight || flight.variant !== expected_variant) {
    return false;
  }
  if (expected_variant === "pending" && flight.target_pending_id !== input.node_id) {
    return false;
  }
  if (flight.target_node_id !== null) {
    return flight.target_node_id === input.node_id;
  }
  if (flight.phase !== "waiting") {
    return false;
  }
  if (flight.baseline_ids.has(input.node_id)) {
    return false;
  }
  if (
    flight.conversation_id !== null &&
    flight.conversation_id !== input.conversation_id
  ) {
    return false;
  }
  if (input.created_at < flight.started_at - CLAIM_TIME_TOLERANCE_MS) {
    return false;
  }
  const actual_content = input.content.trim();
  if (actual_content !== flight.content) {
    // 只发附件时后端会补「请阅读以下附件内容。」作为展示正文；
    // 这类节点仍应认领成功，文字幽灵不生成，由附件卡片完成飞行。
    const synthesized_attachment_text =
      flight.content === "" &&
      flight.attachments.length > 0 &&
      actual_content.length > 0;
    if (!synthesized_attachment_text) {
      return false;
    }
  }
  if (!attachments_match(flight.attachments, input.attachments)) {
    return false;
  }
  current_flight = {
    ...flight,
    conversation_id: flight.conversation_id ?? input.conversation_id,
    target_node_id: input.node_id,
  };
  emit();
  return true;
}

export function set_message_flight_phase(id: string, phase: "flying"): void {
  if (!current_flight || current_flight.id !== id || current_flight.phase === phase) {
    return;
  }
  current_flight = { ...current_flight, phase };
  emit();
}

export function finish_message_flight(id: string): void {
  if (!current_flight || current_flight.id !== id) {
    return;
  }
  current_flight = null;
  emit();
}

export function cancel_message_flight(id?: string): void {
  if (!current_flight) {
    return;
  }
  if (id !== undefined && current_flight.id !== id) {
    return;
  }
  current_flight = null;
  emit();
}
