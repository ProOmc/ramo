/**
 * Shared context-fill calculation used by the composer meter and the
 * Settings Session tab.
 *
 * It projects the NEXT request, because that is what decides whether the
 * model still fits:
 *  - anchored on the last real model call (its actual prompt + output),
 *  - minus the tool results that the wire will stub once their turn is
 *    complete (a long tool-heavy turn is mostly this),
 *  - plus everything added since that call,
 *  - or, with no call yet, an estimate of the transcript (tool results
 *    included) plus a system-prompt/tool-schema allowance.
 * It never reports a static or fake number.
 */
import { useMemo } from 'react';
import type { ChatMessage } from './chat';

export interface ContextUsage {
  ctxWindow: number;
  used: number;
  percent: number;
  /** Anchored on a real model call (the strongest projection available). */
  measured: boolean;
  /** Always a projection of the next request, not the last call's reading. */
  projected: boolean;
  /** Speed of the last measured model call, for the hover readout. */
  prefillTps: number | null;
  decodeTps: number | null;
  promptTokens: number | null;
  outputTokens: number | null;
}

const positive = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Approximate length of a descriptive tool stub, in characters. */
const STUB_CHARS = 160;
/** System prompt + tool schemas when there is no call to anchor on. */
const PROMPT_OVERHEAD_TOKENS = 1200;

function messageChars(message: ChatMessage): number {
  let size = String(message.user ?? '').length + String(message.assistant ?? '').length;
  if (message.attachments?.length) size += JSON.stringify(message.attachments).length;
  if (message.toolResults?.length) size += JSON.stringify(message.toolResults).length;
  return size;
}

/** Characters the wire will drop by stubbing this message's long tool results. */
function toolResultSavings(message: ChatMessage): number {
  if (!message.toolResults?.length) return 0;
  let saved = 0;
  for (const row of message.toolResults) {
    const length = JSON.stringify(row).length;
    if (length > 200) saved += length - STUB_CHARS;
  }
  return saved;
}

export function computeContextUsage(messages: Array<ChatMessage & { activity?: unknown }>, harnessContext?: number): ContextUsage {
  let ctxWindow = 16384;
  if (Number.isFinite(harnessContext) && (harnessContext as number) >= 4096) ctxWindow = Math.floor(harnessContext as number);

  // The wire treats everything before the newest user message as a completed
  // turn: those tool results are stubbed in the next request.
  let lastUserIdx = -1;
  messages.forEach((message, index) => { if (String(message.user ?? '').trim()) lastUserIdx = index; });

  // Anchor on the newest call with real usage.
  let anchor = -1;
  let anchorTokens = 0;
  let prefillTps: number | null = null;
  let decodeTps: number | null = null;
  let promptTokens: number | null = null;
  let outputTokens: number | null = null;
  for (let i = messages.length - 1; i >= 0 && anchor < 0; i -= 1) {
    const calls = (messages[i]?.activity as { calls?: Array<{ metrics?: Record<string, unknown> | null }> } | undefined)?.calls;
    if (!Array.isArray(calls)) continue;
    for (let j = calls.length - 1; j >= 0; j -= 1) {
      const m = calls[j]?.metrics;
      if (!m) continue;
      const prompt = Number(m.prompt_tokens ?? 0) || 0;
      const output = Number(m.output_tokens ?? 0) || 0;
      if (prompt + output > 0) {
        anchor = i;
        anchorTokens = prompt + output;
        prefillTps = positive(m.prompt_tps);
        decodeTps = positive(m.output_tps);
        promptTokens = positive(m.prompt_tokens);
        outputTokens = positive(m.output_tokens);
        break;
      }
    }
  }

  let used: number;
  if (anchor >= 0) {
    // Project from the measured call: remove what the next wire will stub,
    // add what arrived since.
    let projected = anchorTokens;
    for (let i = 0; i <= anchor; i += 1) {
      if (i < lastUserIdx) projected -= Math.ceil(toolResultSavings(messages[i]) / 4);
    }
    for (let i = anchor + 1; i < messages.length; i += 1) projected += Math.ceil(messageChars(messages[i]) / 4);
    used = projected;
  } else {
    let chars = 0;
    messages.forEach((message, index) => {
      chars += messageChars(message);
      if (index < lastUserIdx) chars -= toolResultSavings(message);
    });
    used = Math.ceil(Math.max(0, chars) / 4) + PROMPT_OVERHEAD_TOKENS;
  }
  used = Math.max(0, Math.round(used));
  const percent = Math.min(100, Math.max(0, Math.round((used / Math.max(1, ctxWindow)) * 100)));
  return { ctxWindow, used, percent, measured: anchor >= 0, projected: true, prefillTps, decodeTps, promptTokens, outputTokens };
}

export function useContextUsage(messages: Parameters<typeof computeContextUsage>[0], harnessContext?: number): ContextUsage {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => computeContextUsage(messages, harnessContext), [messages, harnessContext]);
}
