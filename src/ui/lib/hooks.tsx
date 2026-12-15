/**
 * Shared shell state packaged as one context + one hook set.
 * The legacy renderer scattered this across window globals; here it is
 * one typed provider — the React tree re-renders instead of the legacy
 * 120 ms full-DOM sweeps.
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react';
import { assistantApi, conversationMessages, isBusy, activeChat, type ChatMessage, type ChatRecord } from './chat';
import { isBrowserTool } from '../browser/pane-wire';

export interface ShellToast { text: string; key: number; action?: { label: string; run: () => void } }
export interface ShellValue {
  page: string;
  setPage: (page: string) => void;
  toast: ShellToast | null;
  showToast: (text: string, action?: { label: string; run: () => void }) => void;
  clearToast: () => void;
  chatVersion: number;
  bumpChat: () => void;
  inlineOpen: Record<string, boolean>;
  toggleInline: (key: string) => void;
  inlineDetailOpen: Record<string, boolean>;
  toggleInlineDetail: (key: string, open?: boolean) => void;
  liveText: string;
  liveThinking: string;
  browserLive: boolean;
  /** The chat that drove the browser; the inline card shows only there. */
  browserChatId: string | null;
  busy: boolean;
  activeChatId: string;
  /** A brand-new conversation page is a draft, not a chat: no record or
   * sidebar row exists until the first message is sent from it. */
  draftChat: boolean;
  draftModel?: string;
  setDraftModel: (id: string | undefined) => void;
  chatNavigation: { readonly current: number };
  startDraftChat: () => void;
  endDraftChat: () => void;
  messages: ChatMessage[];
  chat: ChatRecord | undefined;
  pendingUser: string | null;
  pendingChatId: string | null;
  /** Attachment names of the pending message, shown as soon as it is sent. */
  pendingAttachments: Array<{ kind: string; name: string }>;
  submitPendingUser: (text: string, attachments?: Array<{ kind: string; name: string }>, owner?: string) => void;
}
const ShellContext = createContext<ShellValue | null>(null);

export function ShellProvider({ children }: { children: ReactNode }) {
  const [page, setPage] = useState('home');
  const [toast, setToast] = useState<ShellToast | null>(null);
  const [chatVersion, setChatVersion] = useState(0);
  const [inlineOpen, setInlineOpen] = useState<Record<string, boolean>>({});
  const [inlineDetailOpen, setInlineDetailOpen] = useState<Record<string, boolean>>({});
  const [liveText, setLiveText] = useState('');
  const [liveThinking, setLiveThinking] = useState('');
  const [browserLive, setBrowserLive] = useState(false);
  const [browserChatId, setBrowserChatId] = useState<string | null>(null);
  const [busy, setBusy] = useState(isBusy());
  const [draftChat, setDraftChat] = useState(false);
  const [draftModel, setDraftModel] = useState<string | undefined>(() => {
    try { return localStorage.getItem('ramo-draft-model') || undefined; } catch { return undefined; }
  });
  // Invalidate in-flight preparation on the click itself, before React redraws.
  const chatNavigation = useRef(0);
  const startDraftChat = useCallback(() => { chatNavigation.current++; setDraftChat(true); }, []);
  const endDraftChat = useCallback(() => { chatNavigation.current++; setDraftChat(false); }, []);
  const [pendingUser, setPendingUser] = useState<string | null>(null);
  const [pendingChatId, setPendingChatId] = useState<string | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<Array<{ kind: string; name: string }>>([]);
  const liveRef = useRef({ text: '', thinking: '' });
  const pendingRef = useRef<{ chatId: string; baseline: number } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const bumpChat = useCallback(() => setChatVersion((v) => v + 1), []);

  const submitPendingUser = useCallback((text: string, attachments: Array<{ kind: string; name: string }> = [], owner?: string) => {
    const clean = String(text || '').trim();
    if (clean) {
      const chatId = activeChat()?.id ?? 'main';
      pendingRef.current = { chatId, baseline: conversationMessages().length };
      setPendingChatId(chatId);
      setPendingUser(clean);
      setPendingAttachments(attachments);
    } else {
      if (owner && pendingRef.current?.chatId !== owner) return;
      pendingRef.current = null;
      setPendingChatId(null);
      setPendingUser(null);
      setPendingAttachments([]);
    }
  }, []);
  const showToast = useCallback((text: string, action?: { label: string; run: () => void }) => {
    window.clearTimeout(toastTimer.current);
    setToast({ text, key: Date.now(), action });
    // Undo and other actions must not vanish while the user is reading or
    // navigating to them. Actionable notices stay until acted on or dismissed.
    if (!action) toastTimer.current = window.setTimeout(() => setToast(null), 6000);
  }, []);
  const clearToast = useCallback(() => {
    window.clearTimeout(toastTimer.current);
    setToast(null);
  }, []);

  const toggleInline = useCallback((key: string) => {
    setInlineOpen((prev) => ({ ...prev, [key]: !(prev[key] ?? false) }));
  }, []);
  const toggleInlineDetail = useCallback((key: string, open?: boolean) => {
    setInlineDetailOpen((prev) => ({ ...prev, [key]: open ?? !prev[key] }));
  }, []);

  // Subscribe to the runtime's own event stream; keep views fresh.
  useEffect(() => {
    if (typeof window.RamoRuntime?.onEvent !== 'function') return undefined;
    const unsubscribe = window.RamoRuntime.onEvent((event: { type?: unknown; toolName?: unknown; assistantMessageEvent?: { type?: string; delta?: string; content?: string } }) => {      const type = String((event as { type?: unknown })?.type ?? '');
      const toolName = (event as { toolName?: unknown })?.toolName;
      const assistantMessageEvent = (event as { assistantMessageEvent?: { type?: string; delta?: string; content?: string } })?.assistantMessageEvent;
      if ((type === 'tool_execution_start' || type === 'tool_execution_end') && isBrowserTool(toolName)) {
        // Remember which chat owns the browser activity so the inline card
        // cannot leak into another chat (or a new one) after switching.
        setBrowserChatId(activeChat()?.id ?? 'main');
        setBrowserLive(true);
      }
      if (type === 'agent_start') { setBrowserLive(false); setBrowserChatId(null); }
      if (type === 'message_update' && assistantMessageEvent) {
        if (assistantMessageEvent.type === 'text_delta' || assistantMessageEvent.type === 'text_start') {
          liveRef.current.text = liveRef.current.text + (assistantMessageEvent.delta ?? '');
        } else if (assistantMessageEvent.type === 'thinking_delta') {
          liveRef.current.thinking = liveRef.current.thinking + (assistantMessageEvent.delta ?? '');
        } else if (assistantMessageEvent.type === 'text_end' || assistantMessageEvent.type === 'thinking_end') {
          // The per-phase buffers reset at boundaries the engine owns.
        }
        setLiveText(liveRef.current.text);
        setLiveThinking(liveRef.current.thinking);
      } else if (type === 'agent_start' || type === 'agent_settled' || type === 'message_end'
        || type === 'tool_execution_start' || type === 'tool_execution_end'
        || type === 'changes' || type === 'work_progress') {
        setBusy(isBusy());
        if (type === 'agent_start') { liveRef.current = { text: '', thinking: '' }; setLiveText(''); setLiveThinking(''); }
        if (type === 'message_end' || type === 'agent_settled') {
          liveRef.current = { text: '', thinking: '' };
          setLiveText(''); setLiveThinking('');
          setBusy(isBusy());
        }
        bumpChat();
      } else if (type === 'background_job_done') {
        const record = event as unknown as Record<string, unknown>;
        const jobId = String(record.jobId ?? 'job');
        const exitCode = String(record.exitCode ?? '?');
        const tail = String(record.output ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? '';
        showToast(`Background job ${jobId} finished (exit ${exitCode})${tail ? `: ${tail.slice(0, 120)}` : ''}.`);
        bumpChat();
      }
    });
    return unsubscribe;
  }, [bumpChat]);

  // Live inline activity: the extension emits onto researchEvents for every
  // step and call; re-render the inline rows so thinking and searches stream.
  useEffect(() => {
    const api = (window as unknown as { __ramoAssistantInstance?: { researchEvents?: { subscribe?: (fn: () => void) => () => void } } }).__ramoAssistantInstance;
    const bus = api?.researchEvents;
    if (typeof bus?.subscribe !== 'function') return undefined;
    let timer: number | undefined;
    const unsubscribe = bus.subscribe(() => {
      setBusy(isBusy());
      window.clearTimeout(timer);
      timer = window.setTimeout(() => bumpChat(), 120);
    });
    return () => { window.clearTimeout(timer); unsubscribe?.(); };
  }, [bumpChat]);

  // A slow freshness tick covers anything the events miss (legacy parity, gentler).
  useEffect(() => {
    const timer = window.setInterval(() => { setBusy(isBusy()); bumpChat(); }, 500);
    return () => window.clearInterval(timer);
  }, [bumpChat]);

  const chat = useMemo(() => activeChat(), [chatVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const messages = useMemo(() => (draftChat ? [] : conversationMessages()), [chatVersion, draftChat]); // eslint-disable-line react-hooks/exhaustive-deps

  // Retire the optimistic row only when its chat gains a new message or is
  // deleted. Switching to another chat must NOT clear it: coming back to a
  // still-generating chat has to show the message that is in flight. Matching
  // by text broke repeated questions, so the baseline index is used instead.
  useEffect(() => {
    if (!pendingUser) return;
    const pending = pendingRef.current;
    if (!pending) { setPendingUser(null); setPendingChatId(null); return; }
    const chats = (assistantApi() as { engine?: { store?: { data?: { chats?: ChatRecord[] } } } } | undefined)?.engine?.store?.data?.chats ?? [];
    const stillExists = chats.length === 0 || chats.some((c) => c.id === pending.chatId);
    const landed = pending.chatId === (chat?.id ?? 'main') && messages.length > pending.baseline;
    if (landed || !stillExists) { pendingRef.current = null; setPendingUser(null); setPendingChatId(null); setPendingAttachments([]); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatVersion, chat?.id, messages.length]);

  const value: ShellValue = {
    page,
    setPage,
    toast,
    showToast,
    clearToast,
    chatVersion,
    bumpChat,
    inlineOpen,
    toggleInline,
    inlineDetailOpen,
    toggleInlineDetail,
    liveText,
    liveThinking,
    browserLive,
    browserChatId,
    busy,
    activeChatId: chat?.id ?? 'main',
    draftChat,
    draftModel,
    setDraftModel,
    chatNavigation,
    startDraftChat,
    endDraftChat,
    pendingUser,
    pendingChatId,
    pendingAttachments,
    submitPendingUser,
    messages,
    chat,
  };
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}

export function useShell(): ShellValue {
  const ctx = useContext(ShellContext);
  if (!ctx) throw new Error('useShell must be used inside <ShellProvider>.');
  return ctx;
}
