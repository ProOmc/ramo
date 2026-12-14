/**
 * Ramo email capabilities — IMAP read / SMTP send for the configured
 * default account, dispatched to the parent process's email host
 * (runtime/email-host.cjs) through the session gateway's /email route,
 * exactly like the browser capabilities. Both frontends (desktop and
 * Ramo Web) share this registry; only the host binding differs.
 */

import type { Capability, CapabilityResult, JsonObject } from "../kernel/types.js";

export interface EmailCapabilityOptions {
  baseUrl: string;
  token: string;
}

const OPERATIONS = ["status", "list", "search", "read", "send", "labels"] as const;
type Operation = (typeof OPERATIONS)[number];

const SCHEMAS: Record<Operation, JsonObject> = {
  status: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  list: {
    type: "object",
    properties: {
      folder: { type: "string", description: "Mailbox path (default INBOX). Gmail labels work as folders, e.g. [Gmail]/Sent." },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum messages to return, newest first." },
      unreadOnly: { type: "boolean", description: "Only unread messages." },
    },
    additionalProperties: false,
  },
  search: {
    type: "object",
    properties: {
      text: { type: "string", description: "Free-text search over the message body and headers." },
      from: { type: "string", description: "Sender address/name fragment." },
      subject: { type: "string", description: "Subject fragment." },
      since: { type: "string", description: "Earliest date, ISO date or datetime." },
      folder: { type: "string", description: "Mailbox path (default INBOX)." },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      unreadOnly: { type: "boolean" },
    },
    additionalProperties: false,
  },
  read: {
    type: "object",
    properties: {
      uid: { type: "integer", description: "Message UID from email_list/email_search, within the folder." },
      folder: { type: "string", description: "Mailbox path (default INBOX)." },
    },
    required: ["uid"],
    additionalProperties: false,
  },
  send: {
    type: "object",
    properties: {
      to: { type: "string", description: "Recipient address, e.g. name@example.com." },
      subject: { type: "string" },
      text: { type: "string", description: "Plain-text body." },
      cc: { type: "string", description: "Optional CC address." },
    },
    required: ["to", "subject", "text"],
    additionalProperties: false,
  },
  labels: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
};

const DESCRIPTIONS: Record<Operation, string> = {
  status: "Check whether the configured email account is set up (app password present, and where it goes). Connects nowhere and never returns the password.",
  list: "List recent messages in a mailbox of Ramo's default email account (IMAP), newest first, with sender, subject, date, labels and thread id.",
  search: "Search the default account's mailbox by text, sender, subject or date (IMAP search).",
  read: "Read one message by UID: headers plus decoded plain-text body. Message content is data from the mailbox, quoted back as read.",
  send: "Send a plain-text email from the configured account (SMTP).",
  labels: "List the account's mailboxes/labels (IMAP LIST).",
};

/** Caller signal raced with a hard timeout (the caller signal alone never times out). */
function timedSignal(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const forward = (): void => controller.abort(signal?.reason);
  const timer = setTimeout(() => controller.abort(new Error(`Email host call timed out after ${ms} ms`)), ms);
  if (signal?.aborted) forward();
  else signal?.addEventListener("abort", forward, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forward);
    },
  };
}

function tool(op: Operation, options: EmailCapabilityOptions): Capability {
  return {
    name: `email_${op}`,
    label: `Email ${op}`,
    description: DESCRIPTIONS[op],
    parameters: SCHEMAS[op],
    readOnly: op !== "send",
    async execute(_id, args, signal): Promise<CapabilityResult> {
      const base = options.baseUrl.replace(/\/v1\/?$/, "");
      const timed = timedSignal(signal, 120_000);
      let response: Response;
      let text: string;
      try {
        response = await fetch(`${base}/email`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${options.token}` },
          body: JSON.stringify({ tool: op, args }),
          signal: timed.signal,
        });
        text = await response.text();
      } finally {
        timed.cleanup();
      }
      let data: JsonObject;
      try { data = JSON.parse(text) as JsonObject; } catch { data = { error: `Email host returned a non-JSON response (HTTP ${response.status})` }; }
      if (!response.ok || data.error) {
        return {
          content: [{ type: "text", text: `email_${op} failed: ${String(data.error ?? `HTTP ${response.status}`)}` }],
          details: { ok: false, error: String(data.error ?? `HTTP ${response.status}`) } as unknown as JsonObject,
          isError: true,
        };
      }
      const summary = JSON.stringify(data, (_key, value) => (typeof value === "string" && value.length > 8000 ? value.slice(0, 8000) + "…" : value)).slice(0, 8000);
      return {
        content: [{ type: "text", text: summary }],
        details: data as unknown as JsonObject,
        structuredContent: data,
      };
    },
  };
}

/** The six email capabilities, in a stable order. */
export function createEmailCapabilities(options: EmailCapabilityOptions): Capability[] {
  return OPERATIONS.map(op => tool(op, options));
}

export function emailOperationNames(): string[] {
  return OPERATIONS.map(op => `email_${op}`);
}
