'use strict';
/**
 * Per-model sampling, aligned to each vendor's published recommendations for
 * the two modes Ramo actually runs in:
 *
 *  - chat:    conversational turns with no tools (or a plain question).
 *  - agentic: turns where tools are available (the agent works on the PC).
 *
 * Utility calls (compaction summaries, repair drafts, receipt/ack side calls)
 * are neither: they run at a low temperature so a summary stays a summary.
 *
 * Only temperature and the nucleus parameters are expressed here. The
 * runtime forwards temperature/top_p/top_k/min_p; a model server that does
 * not know a field ignores it.
 *
 * Vendor values checked (Dec 2026):
 *  - Qwen4 35B thinking:  temperature 1.0, top_p 0.95, top_k 20
 *  - Inkling / Unbound v3: temperature 1.0 (chat/creative), 0.6 (agents/coding),
 *                         top_p 1.0, top_k 0, min_p 0
 *  - Qwen 3.6 35B:        temperature 0.6, top_p 0.95, top_k 20
 *  - Heretic 9B / 4B (Qwen3.5 fine-tunes): thinking 1.0, work 0.6, top_p 0.95, top_k 20
 *
 * the owner’s general-chat choice (Dec 8): Qwen4 and Unbound chat run at 0.7, a
 * balance he prefers for research and everyday use, instead of the vendors'
 * 1.0 thinking value. Agentic work stays at each vendor's 0.6.
 */

const PROFILES = Object.freeze({
  qwen4: Object.freeze({
    chat: Object.freeze({ temperature: 0.7, topP: 0.95, topK: 20, minP: 0 }),
    agentic: Object.freeze({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 }),
  }),
  unbound: Object.freeze({
    chat: Object.freeze({ temperature: 0.7, topP: 1.0, topK: 0, minP: 0 }),
    agentic: Object.freeze({ temperature: 0.6, topP: 1.0, topK: 0, minP: 0 }),
  }),
  qwen36: Object.freeze({
    chat: Object.freeze({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 }),
    agentic: Object.freeze({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 }),
  }),
  heretic9b: Object.freeze({
    chat: Object.freeze({ temperature: 1.0, topP: 0.95, topK: 20, minP: 0 }),
    agentic: Object.freeze({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 }),
  }),
  heretic4b: Object.freeze({
    chat: Object.freeze({ temperature: 1.0, topP: 0.95, topK: 20, minP: 0 }),
    agentic: Object.freeze({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 }),
  }),
});

/** Summaries, repair drafts and receipt/ack side calls: steady and low. */
const UTILITY = Object.freeze({ temperature: 0.3, topP: 0.9, topK: 0, minP: 0 });

/** Unknown models keep the previous conservative general-purpose values. */
const FALLBACK = Object.freeze({
  chat: Object.freeze({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 }),
  agentic: Object.freeze({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 }),
});

function familyOf(key) {
  const k = String(key || '').toLowerCase();
  if (!k) return null;
  if (k.includes('basalt') || k.includes('qwen4')) return 'qwen4';
  if (k.includes('qwen36') || k.includes('qwen3.6') || k.includes('qwen3-6')) return 'qwen36';
  if (k.includes('unbound') || k.includes('inkling-unbound')) return 'unbound';
  if (k.includes('heretic-9b') || k.includes('qwen35-9b')) return 'heretic9b';
  if (k.includes('heretic-4b') || k.includes('fast') || k.includes('qwen3.5:4b')) return 'heretic4b';
  if (k.includes('inkling')) return 'unbound';
  return null;
}

/**
 * The sampling values for a model in a mode.
 * @param {string} key profile id or model name (either is enough)
 * @param {{agentic?: boolean, utility?: boolean}} [options]
 */
function samplingFor(key, options = {}) {
  if (options.utility) return { ...UTILITY };
  const profile = PROFILES[familyOf(key)] || FALLBACK;
  return { ...(options.agentic ? profile.agentic : profile.chat) };
}

module.exports = { samplingFor, familyOf, PROFILES, UTILITY, FALLBACK };
