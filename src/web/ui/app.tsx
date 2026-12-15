import { Core, CoreReadout, useCoreStatus } from '../../ui/layout/Core';
import { FeedPage } from '../../ui/pages/FeedPage';
import { AgentBrowser,TaskList } from '../../ui/AgentViews';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderMarkdown } from '../../ui/lib/markdown';
import { ChatWelcome } from '../../ui/conversation/ChatWelcome';
import { RamoDialogProvider, useRamoDialog } from '../../ui/dialogs/RamoDialog';
import { useChatDraft } from '../../ui/lib/useChatDraft';
import { readDraftRoute, savedDraftText, saveDraftRoute, discardDraftRoute, type DraftRoute } from './draft-route';
import { clearPendingSend, pendingSendKey, readPendingSend, rememberPendingSend, replayTextSend, type Delivery, type PendingSend } from './pending-send';
import { copyText } from '../../ui/lib/clipboard';
import '../../ui/design/tokens.css';
import './web.css';
import { MemoryPage, SessionsPage, ResourcesSettings, SystemSettings, DiscordSettings, ConnectionsSettings, TextWorkspace, requestJson } from './pages';

type Model = { id: string; label: string; model: string; detail: string; port?: number; kind?: string; tier?: string; tiers?: string[]; context: number; online: boolean; ready: boolean; starting?: boolean; startupMessage?: string; endpoint: string; temperature?: number };
type Chat = { memoryIsolation?:boolean; scopeReview?:boolean; revision?:number; id: string; title: string; model: string; thinking: string; permission: string; updated: number; pinned?: boolean; archived?: boolean; cwd?: string; mode?: 'assistant' | 'project'; contextWindow?: number; temperature?: number };
type ToolCall = { id?: string; name: string; arguments?: unknown };
type LiveTool = { id: string; name: string; status: string; result?: string };
type AttachmentMeta = { name: string; originalCharacters: number; truncated: boolean; convertedBy: string; ocrUsed: boolean };
type MessagePart = { type: 'thinking'; text: string } | { type: 'text'; text: string } | { type: 'toolCall'; call: ToolCall };
type LiveSegment = { kind: 'thinking'; text: string } | { kind: 'text'; text: string } | { kind: 'tool'; tool: LiveTool };
type LivePayload = { taskId?:string; chatId: string; sessionId?: string; generating?: boolean; segments: LiveSegment[] };
type Message = { entryId?: string; role: 'user' | 'assistant' | 'tool'; text: string; parts?: MessagePart[]; at: number; status?: string; error?: string; thinking?: string; toolCalls?: ToolCall[]; toolName?: string; toolCallId?: string; isError?: boolean; images?: { data: string; mimeType: string }[]; attachments?: AttachmentMeta[]; usage?: { input?: number; output?: number; totalTokens?: number; outputTps?: number }; durationMs?: number; model?: string };
type ContextState = { tokens: number | null; contextWindow: number; percent: number | null };
type Boot = { models: Model[]; chats: Chat[]; activeId: string; messages: Message[]; context: ContextState; compaction?: { count: number } | null; live?: LivePayload | null };
type ImageAttachment = { data: string; mimeType: string; name: string };
type DocumentAttachment = { data: string; mimeType: string; name: string; preparing?: boolean };
type Page = 'chat' | 'browser' | 'memory' | 'sessions' | 'feed' | 'settings' | 'chat-settings';
class ApiResponseError extends Error {}
type PhoneSessionState = { authorized: boolean; required: boolean };
const readPhoneSession = async (): Promise<PhoneSessionState> => {
  const response = await fetch('/api/phone/session', { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not check the connection to your PC.');
  return response.json();
};
const checkPhoneSession = () => window.dispatchEvent(new Event('ramo-check-phone-session'));
const post = async (url: string, body: unknown = {}) => {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && url !== '/api/phone/session') checkPhoneSession();
    throw new ApiResponseError(data.error || 'Ramo could not complete that request.');
  }
  return data;
};
const errorText = (reason: unknown): string => reason instanceof Error ? reason.message : String(reason);
const shortModel = (model?: Model) => model?.label || 'Local model';
const modelState = (model: Model) => model.kind === 'api' ? 'Cloud' : model.starting ? 'Starting' : model.ready ? 'Ready' : 'Offline';
const timeLabel = (stamp: number) => new Date(stamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

function usePerChat<T>(id:string,empty:T){
  const [items,set]=useState<Record<string,T>>({});
  const update=(next:T|((previous:T)=>T),key=id)=>set(old=>({...old,[key]:typeof next==='function'?(next as (prev:T)=>T)(old[key]??empty):next}));
  return [items[id]??empty,update] as const;
}
function Icon({ name }: { name: 'menu' | 'plus' | 'send' | 'stop' | 'close' | 'settings' | 'chat' | 'image' | 'back' | 'copy' | 'memory' | 'sessions' | 'file' | 'search' | 'globe' | 'up' | 'feed' | 'more' }) {
  if (name === 'more') return <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" /></svg>;
  const paths = {
    menu: 'M4 7h16M4 12h16M4 17h16', plus: 'M12 5v14M5 12h14', send: 'M4 12 20 4l-5 16-3-8-8-0Zm8 0 8-8',
    search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12Zm10 16-4.3-4.3', globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-9 9h18M12 3c2.5 2.6 3.9 5.7 3.9 9S14.5 18.4 12 21c-2.5-2.6-3.9-5.7-3.9-9S9.5 5.6 12 3Z', up: 'M12 19V5M5 12l7-7 7 7',
    stop: 'M7 7h10v10H7z', close: 'm6 6 12 12M18 6 6 18', settings: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
    chat: 'M4 5h16v12H8l-4 4V5Z', image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M16 9h.01', back: 'm15 5-7 7 7 7', copy: 'M9 9h11v11H9zM5 15V4h11',
    memory: 'M12 3a5 5 0 0 0-5 5v1a4 4 0 0 0 0 8h10a4 4 0 0 0 0-8V8a5 5 0 0 0-5-5ZM9 11h6M9 15h4', sessions: 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h5', file: 'M6 3h8l4 4v14H6zM14 3v5h5', feed: 'M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16M5 19h.01',
  };
  return <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

function argumentText(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value || {}, null, 2);
}
function Collapsible({ summary, className = '', children }: { summary: string; className?: string; children: React.ReactNode }) {
  return <details className={'web-process '+className}><summary>{summary}</summary>{children}</details>;
}

type SavedStep =
  | { kind: 'thinking'; key: string; text: string }
  | { kind: 'tool'; key: string; call?: ToolCall; result?: Message };

function chatTurns(messages: Message[]) {
  const turns: { key: string; messages: Message[]; activity: SavedStep[] }[] = [];
  let turn: (typeof turns)[number] | undefined;
  const pending = new Map<string, SavedStep & { kind: 'tool' }>();
  messages.forEach((message, index) => {
    const key = message.entryId || message.at + '-' + index;
    if (!turn || message.role === 'user') {
      turn = { key, messages: [], activity: [] };
      turns.push(turn);
      pending.clear();
    }
    const { activity } = turn;
    if (message.role === 'tool') {
      const step = message.toolCallId ? pending.get(message.toolCallId) : undefined;
      if (step && !step.result) step.result = message;
      else activity.push({ kind: 'tool', key, result: message });
      return;
    }
    if (message.role === 'assistant') {
      const parts: MessagePart[] = message.parts?.length ? message.parts : [
        ...(message.thinking ? [{ type: 'thinking' as const, text: message.thinking }] : []),
        ...(message.toolCalls || []).map(call => ({ type: 'toolCall' as const, call })),
      ];
      parts.forEach((part, i) => {
        const partKey = key + '-' + i;
        if (part.type === 'thinking' && part.text.trim()) activity.push({ kind: 'thinking', key: partKey, text: part.text });
        if (part.type === 'toolCall') {
          const step = { kind: 'tool' as const, key: partKey, call: part.call };
          activity.push(step);
          if (part.call.id) pending.set(part.call.id, step);
        }
      });
      if (!message.text?.trim() && !parts.some(part => part.type === 'text' && part.text.trim())
        && !message.images?.length && !message.attachments?.length && message.status !== 'error' && !message.error) return;
    }
    turn.messages.push(message);
  });
  return turns;
}

function SavedActivity({ steps }: { steps: SavedStep[] }) {
  if (!steps.length) return null;
  const tools = steps.filter(step => step.kind === 'tool');
  const failures = tools.filter(step => step.result?.isError).length;
  const summary = tools.length
    ? 'Activity · ' + tools.length + (tools.length === 1 ? ' tool' : ' tools') + (failures ? ' · ' + failures + ' failed' : '')
    : 'Thinking';
  return <Collapsible className="web-saved-activity" summary={summary}>
    <div className="web-activity-log">{steps.map(step => step.kind === 'thinking'
      ? <Collapsible key={step.key} summary="Thinking"><pre>{step.text}</pre></Collapsible>
      : <Collapsible key={step.key} summary={(step.call?.name || step.result?.toolName || 'Tool') + (step.result?.isError ? ' · failed' : '')}>
        {step.call && <pre>Inputs{'\n'}{argumentText(step.call.arguments)}</pre>}
        {step.result && <pre>Result{'\n'}{step.result.text || 'No textual result'}</pre>}
      </Collapsible>)}</div>
  </Collapsible>;
}

/** Plain-words label for a tool step in the live activity strip. */
function toolStepLabel(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('web_search') || n === 'search') return 'Searching the web';
  if (n.includes('web_read')) return 'Reading a page';
  if (n === 'read' || n === 'read_file') return 'Reading a file';
  if (n === 'write' || n === 'write_file') return 'Writing a file';
  if (n === 'edit' || n === 'edit_file') return 'Editing a file';
  if (n === 'markdown_create') return 'Creating a markdown file';
  if (n === 'markdown_edit') return 'Editing a markdown file';
  if (n.includes('bash') || n.includes('shell') || n.includes('exec')) return 'Running a command';
  if (n.includes('browser')) return 'Using the browser';
  if (n === 'social_read') return 'Reading social media';
  if (n === 'x_read') return 'Reading an X post';
  if (n === 'recall_tool_output') return 'Recalling an earlier result';
  if (n.includes('automation')) return 'Managing automations';
  if (n.includes('email') || n.includes('mail')) return 'Checking email';
  return 'Using a tool';
}
function elapsedShort(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
/**
 * Live activity strip (Octopus-inspired, idea only): one slim line while a
 * turn runs — current step in plain words + active model — folded by the
 * same remembered preference as every other detail block. Expanded it shows
 * the recent tool steps and a compact turn summary. Rendered only inside
 * the busy live article, so it hides itself when idle. Reads only the
 * segments the turn already emits; no extra calls, no polling beyond a 1s
 * local clock while busy.
 */
function ActivityStrip({ segments, fallbackTools = [], fallbackThinking = '', modelLabel, elapsedMs, fallback = '' }: { segments: LiveSegment[]; fallbackTools?: LiveTool[]; fallbackThinking?: string; modelLabel: string; elapsedMs: number; fallback?: string }) {
  const segmentTools = segments.flatMap((segment) => segment.kind === 'tool' ? [segment.tool] : []);
  const tools = segmentTools.length ? segmentTools : fallbackTools;
  const thinking = segments.filter(segment => segment.kind === 'thinking');
  const running = [...tools].reverse().find((tool) => tool.status === 'Running');
  const last = segments[segments.length - 1];
  const current = running ? `${toolStepLabel(running.name)}…`
    : !last ? (fallback || 'Working…')
    : last.kind === 'thinking' ? 'Thinking…'
    : last.kind === 'text' ? 'Writing the reply…'
    : 'Thinking…';
  return <Collapsible summary={current} className="web-activity">
    <div className="web-activity-summary">Now · {current} · {modelLabel}<br />{tools.length} tool step{tools.length === 1 ? '' : 's'} · {elapsedShort(elapsedMs)} elapsed</div>
    <div className="web-activity-log">
      {thinking.map((segment, index) => <Collapsible key={index} summary="Thinking"><pre>{segment.text}</pre></Collapsible>)}
      {!thinking.length && fallbackThinking && <Collapsible summary="Thinking"><pre>{fallbackThinking}</pre></Collapsible>}
      {tools.map((tool, index) => <Collapsible key={tool.id || index} summary={tool.name + ' · ' + tool.status.toLowerCase()}>
        {tool.result && <pre>{tool.result}</pre>}
      </Collapsible>)}
    </div>
  </Collapsible>;
}
function copyCodeBlock(event: React.MouseEvent<HTMLElement>) {
  const button = (event.target as HTMLElement | null)?.closest?.('[data-oc-copy-code]') as HTMLElement | null;
  if (!button) return;
  event.preventDefault();
  const code = button.closest('.oc-code-block')?.querySelector('pre code')?.textContent ?? '';
  if (!code) return;
  void copyText(code).then(() => {
    const previous = button.textContent ?? 'Copy block';
    button.textContent = 'Copied!';
    window.setTimeout(() => { button.textContent = previous; }, 1600);
  }).catch(() => { /* clipboard unavailable */ });
}

type MessageAction = { chatId: string; message: Message; trigger: HTMLElement };

function useMessagePress(open?: (element: HTMLElement) => void) {
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const clear = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => clear, []);
  if (!open) return {};
  const control = (target: EventTarget) => target instanceof Element && target.closest('a, button, summary, input, textarea, pre');
  return {
    tabIndex: 0,
    'aria-haspopup': 'dialog' as const,
    'aria-keyshortcuts': 'Shift+F10',
    onPointerDown(event: React.PointerEvent<HTMLElement>) {
      clear();
      if (!event.isPrimary || event.button !== 0 || event.pointerType === 'mouse' || control(event.target)) return;
      const button = event.currentTarget;
      press.current = { x: event.clientX, y: event.clientY, timer: window.setTimeout(() => {
        clear();
        if (window.getSelection()?.isCollapsed === false) window.getSelection()?.removeAllRanges();
        open(button);
      }, 500) };
    },
    onPointerMove(event: React.PointerEvent<HTMLElement>) {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 9) clear();
    },
    onPointerUp: clear, onPointerCancel: clear, onPointerLeave: clear,
    onContextMenu(event: React.MouseEvent<HTMLElement>) {
      if (control(event.target)) return;
      event.preventDefault();
      if (event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === 'touch') return;
      clear();
      open(event.currentTarget);
    },
    onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
      if (event.currentTarget !== event.target) return;
      if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey) || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open(event.currentTarget);
      }
    },
  };
}

function MessageActions({ target, close, revise }: {
  target: MessageAction;
  close(): void;
  revise(action: 'edit' | 'delete', text?: string): Promise<void>;
}) {
  const { message, trigger } = target;
  const dialog = useRef<HTMLDialogElement>(null);
  const backdropPressed = useRef(false);
  const [action, setAction] = useState<'menu' | 'edit' | 'delete'>('menu');
  const [draft, setDraft] = useState(message.text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const sheet = dialog.current;
    sheet?.showModal();
    return () => {
      sheet?.close();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [trigger]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (action === 'menu' || saving) return;
    setSaving(true);
    setError('');
    try { await revise(action, action === 'edit' ? draft.trim() : undefined); close(); }
    catch (reason) { setError(errorText(reason)); setSaving(false); }
  };
  const copy = async () => {
    try { await copyText(message.text); close(); }
    catch { setError('Could not copy this message.'); }
  };
  const userMessage = message.role === 'user';
  return <dialog ref={dialog} className="web-message-actions" aria-label="Message actions"
    onCancel={event => { event.preventDefault(); if (!saving) close(); }}
    onPointerDown={event => { backdropPressed.current = event.currentTarget === event.target; }}
    onClick={event => { if (backdropPressed.current && event.currentTarget === event.target && !saving) close(); }}>
    <form onSubmit={submit}>
      <h2>{action === 'menu' ? (userMessage ? 'Your message' : 'Ramo’s reply') : action === 'edit' ? 'Edit message' : 'Delete message?'}</h2>
      {action === 'menu' ? <>
        {message.text && <button type="button" onClick={() => void copy()}>Copy text</button>}
        {message.text && <button type="button" onClick={() => setAction('edit')}>Edit message</button>}
        <button type="button" className="web-danger" onClick={() => setAction('delete')}>Delete message</button>
      </> : action === 'edit' ? <>
        <textarea aria-label="Message text" value={draft} onChange={event => setDraft(event.target.value)} autoFocus maxLength={16000} disabled={saving} />
        <button type="submit" disabled={saving || !draft.trim() || draft.trim() === message.text}>{saving ? 'Saving…' : 'Save edit'}</button>
      </> : <>
        <p>{userMessage ? 'This removes your message and its replies from this chat.' : 'This removes this reply from the chat.'}</p>
        <button type="submit" className="web-danger" disabled={saving}>{saving ? 'Deleting…' : 'Delete'}</button>
      </>}
      {error && <p role="alert" className="web-error">{error}</p>}
      <button type="button" className="web-message-cancel" onClick={close} disabled={saving}>Cancel</button>
    </form>
  </dialog>;
}

function MessageView({ message, onActions }: {
  message: Message; onActions?: (element: HTMLElement) => void;
}) {
  const press = useMessagePress(onActions);
  const textParts = message.parts?.flatMap(part => part.type === 'text' && part.text.trim() ? [part.text] : []);
  const body = textParts?.length ? textParts : message.text ? [message.text] : [];
  return <article {...press} className={'web-message ' + message.role}>
    {body.map((part, index) => <div key={index} className="web-message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(part) }} />)}
    {!!message.images?.length && <div className="web-message-images">{message.images.map((image, index) => <img key={index} src={`data:${image.mimeType};base64,${image.data}`} alt="Attached" />)}</div>}
    {message.attachments?.map((file) => <div className="web-document-card" key={file.name}><Icon name="file" /><span><strong>{file.name}</strong><small>{file.originalCharacters.toLocaleString()} characters{file.convertedBy ? ` · ${file.convertedBy}` : ''}{file.ocrUsed ? ' · OCR' : ''}{file.truncated ? ' · truncated for context' : ''}</small></span></div>)}
    {message.role === 'assistant' && message.usage && <details className="web-reply-stats">
      <summary>Details</summary>
      <dl className="web-reply-metrics">
        <div><dt>Model</dt><dd>{message.model || 'Local model'}</dd></div>
        {Number(message.usage.outputTps)>0 && <div><dt>Generation speed</dt><dd>{Number(message.usage.outputTps).toFixed(1)} tokens/s</dd></div>}
        {typeof message.usage.input==='number' && <div><dt>Input tokens</dt><dd>{message.usage.input.toLocaleString()}</dd></div>}
        {typeof message.usage.output==='number' && <div><dt>Output tokens</dt><dd>{message.usage.output.toLocaleString()}</dd></div>}
        {!!message.durationMs && <div><dt>Reply time</dt><dd>{(message.durationMs/1000).toFixed(1)} seconds</dd></div>}
      </dl>
    </details>}
    {(message.status === 'error' || message.error) && <p className="web-error">{message.error || 'The local model failed.'}</p>}
  </article>;
}

function App({ authorized }: { authorized: boolean }) {
  const { confirmAction } = useRamoDialog();
  const [models, setModels] = useState<Model[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeId, setActiveId] = useState(()=>sessionStorage.getItem('ramo-selected')||'');
  const [draftSettings, setDraftSettings] = useState<DraftRoute>(() => readDraftRoute(savedDraftText()));
  const routeRef = useRef(draftSettings);
  const configure = (route:DraftRoute, text=savedDraftText()) => {
    routeRef.current=route; setDraftSettings(route); saveDraftRoute(text,route);
  };
  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key && e.key !== 'ramo-chat-draft:__draft' && e.key !== 'ramo-web-new-draft-route-v1') return;
      const route=readDraftRoute(savedDraftText()); routeRef.current=route; setDraftSettings(route);
    };
    window.addEventListener('storage',sync);
    return () => window.removeEventListener('storage',sync);
  }, []);
  const [messageAction,setMessageAction] = useState<MessageAction | null>(null);
  const taskId=useRef(''),navigation=useRef(0),pendingNew=useRef(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const turns = useMemo(() => chatTurns(messages), [messages]);
  const { draft, setDraft, beginSend } = useChatDraft(activeId);
  const [newChatDraft, setNewChatDraft] = useState(activeId === '__draft');
  const [busy, setBusy] = useState(false);
  const [liveSince, setLiveSince] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [liveText, setLiveText] = useState('');
  const [liveThinking, setLiveThinking] = useState('');
  const [liveTools, setLiveTools] = useState<LiveTool[]>([]);
  const [liveSegments, setLiveSegments] = useState<LiveSegment[]>([]);
  const [liveChatId, setLiveChatId] = useState('');
  const [changes, setChanges] = useState<{ path: string }[]>([]);
  const [activity, setActivity] = useState('');
  const [page, setPage] = useState<Page>('chat');
  const [coreOpen, setCoreOpen] = useState(false);
  const core = useCoreStatus(page === 'chat');

  const [drawer, setDrawer] = useState(false);
  const [chatMenu, setChatMenu] = useState<string | null>(null);
  const [chatQuery, setChatQuery] = useState('');
  const [chatSearchIds, setChatSearchIds] = useState<Set<string> | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [error, setError] = useState('');
  const [retries, setRetry] = usePerChat<(() => Promise<void>) | null>(activeId, null);
  const [deliveryEpoch, bumpDelivery] = useState(0);
  const activeSends = useRef(new Set<string>());
  const [deliveryNote, setDeliveryNote] = useState('');
  let pendingSend: PendingSend | null = null;
  let deliveryStorageError = '';
  try { pendingSend = readPendingSend(activeId); }
  catch (error) { deliveryStorageError = errorText(error); }
  const [loading, setLoading] = useState(true);
  const [images, setImages] = usePerChat<ImageAttachment[]>(activeId,[]);
  const [videos, setVideos] = usePerChat<ImageAttachment[]>(activeId,[]);
  const [documentFile, setDocumentFile] = usePerChat<DocumentAttachment | null>(activeId,null);
  const [preparing, setPreparing] = useState(false);
  const [context, setContext] = useState<ContextState>({ tokens: null, contextWindow: 0, percent: null });
  const [workspaceMode, setWorkspaceMode] = useState<'assistant' | 'project'>('assistant');
  const [workspacePath, setWorkspacePath] = useState('');
  const [compactionCount, setCompactionCount] = useState(0);
  const [queue, setQueue] = useState<'follow' | 'steer'>('follow');
  const [queuedSends, setQueuedSends] = useState<{ mode: 'follow' | 'steer'; text: string }[]>([]);
  const [theme, setTheme] = useState(() => localStorage.getItem('ramo-web-theme') || 'graphite');
  const scrollRef = useRef<HTMLDivElement>(null);
  const settingsScroll = useRef<{ chatId: string; top: number } | null>(null);
  useLayoutEffect(() => {
    if (page !== 'chat' || settingsScroll.current === null || !scrollRef.current) return;
    if (settingsScroll.current.chatId === activeId) scrollRef.current.scrollTop = settingsScroll.current.top;
    settingsScroll.current = null;
  }, [page, activeId]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const defaultModel = models.find(row => row.tiers?.includes('fast') || row.tier === 'fast') || models.find(row => row.kind !== 'api');
  const active = newChatDraft ? {id:'__draft',title:'New conversation',permission:'full',updated:0,...draftSettings} as Chat : chats.find((chat) => chat.id === activeId);
  const targetLabel=active ? [active.title,active.model,active.mode==='project'?active.cwd:'Assistant',active.memoryIsolation?'Isolated':'Shared memory'].join(' · ') : 'Choose a conversation';
  const model = models.find((item) => item.id === active?.model) || (!newChatDraft && !active?.model ? defaultModel : undefined);
  const [showJump, setShowJump] = useState(false);
  const [newReply, setNewReply] = useState(false);
  const lastReply = useRef<{ chatId: string; id?: string } | null>(null);
  const stickRef = useRef(true);
  const interactingRef = useRef(false);
  const activeIdRef = useRef(activeId);
  useEffect(() => { activeIdRef.current = activeId; if(activeId)sessionStorage.setItem('ramo-selected',activeId); }, [activeId]);
  // Turn clock for the activity strip: stamped when a turn starts, cleared
  // when idle; a 1s local tick while busy only (no network polling).
  useEffect(() => {
    if (busy) {
      setLiveSince((old) => old ?? Date.now());
      const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
      return () => window.clearInterval(timer);
    }
    setLiveSince(null);
  }, [busy]);
  const appendLiveText = useCallback((kind: 'thinking' | 'text', text: string) => {
    if (!text) return;
    setLiveSegments((old) => {
      const last = old[old.length - 1];
      if (last && last.kind === kind) return [...old.slice(0, -1), { kind, text: last.text + text } as LiveSegment];
      return [...old, { kind, text } as LiveSegment];
    });
  }, []);
  const applyLive = useCallback((payload?: LivePayload | null) => {
    if (!payload || payload.chatId!==activeIdRef.current) return;
    taskId.current=payload.taskId||'';
    setBusy(true);setLiveChatId(payload.chatId);
    const segs = payload.segments || [];
    setLiveSegments(segs);
    setLiveText(segs.flatMap((seg) => seg.kind === 'text' ? [seg.text] : []).join(''));
    setLiveThinking(segs.flatMap((seg) => seg.kind === 'thinking' ? [seg.text] : []).join(''));
    setLiveTools(segs.flatMap((seg) => seg.kind === 'tool' ? [seg.tool] : []));
  }, []);
  const busyRef = useRef(false);
  const pendingChatsRef = useRef(false);
  const refreshFromServer = useCallback(async () => {
    const requestedId = activeIdRef.current;
    const revision = navigation.current;
    try {
      const data = await fetch('/api/bootstrap?chatId='+encodeURIComponent(requestedId)).then((response) => response.json()) as Boot & { error?: string };
      if (data.error || navigation.current !== revision || activeIdRef.current !== requestedId) return;
      setModels(data.models); setChats(data.chats);
      if(activeIdRef.current==='__draft'||(activeIdRef.current&&data.activeId!==activeIdRef.current&&data.chats.some(c=>c.id===activeIdRef.current)))return;
      activeIdRef.current=data.activeId;setActiveId(data.activeId);setMessages(data.messages||[]);
      if(!data.live){setBusy(false);setLiveChatId('');taskId.current='';setActivity('');setLiveSegments([]);setLiveText('');setLiveThinking('');setLiveTools([])}
      if (data.context) setContext(data.context); setCompactionCount(data.compaction?.count || 0);
      applyLive(data.live);
    } catch {}
  }, [applyLive]);

  useEffect(() => { document.documentElement.dataset.ramoTheme = theme; localStorage.setItem('ramo-web-theme', theme); }, [theme]);
  useEffect(() => { busyRef.current = busy; if (!busy && pendingChatsRef.current) { pendingChatsRef.current = false; void refreshFromServer(); } }, [busy, refreshFromServer]);
  useEffect(() => { setWorkspaceMode(active?.mode === 'project' ? 'project' : 'assistant'); setWorkspacePath(active?.cwd || ''); }, [active?.id, active?.mode, active?.cwd]);
  useEffect(() => {
    const requestedId = activeIdRef.current;
    const revision = navigation.current;
    fetch('/api/bootstrap?chatId='+encodeURIComponent(requestedId)).then((response) => response.json()).then((data: Boot & { error?: string }) => {
      if (navigation.current !== revision || activeIdRef.current !== requestedId) return;
      if (data.error) throw new Error(data.error);
      setModels(data.models); setChats(data.chats);
      if(activeIdRef.current==='__draft'||(activeIdRef.current&&data.activeId!==activeIdRef.current&&data.chats.some(c=>c.id===activeIdRef.current)))return;
      activeIdRef.current=data.activeId;setActiveId(data.activeId);setMessages(data.messages||[]);
      if(!data.live){setBusy(false);setLiveChatId('');taskId.current='';setActivity('');setLiveSegments([]);setLiveText('');setLiveThinking('');setLiveTools([])}
      if (data.context) setContext(data.context); setCompactionCount(data.compaction?.count || 0);
      applyLive(data.live);
    }).catch((reason) => setError(errorText(reason))).finally(() => setLoading(false));
  }, []);
  const hadConnection = useRef(false);
  useEffect(() => {
    // A browser stops retrying an EventSource after sign-in expires.
    // Recreate it when access is restored without losing unsent drafts.
    if (!authorized) return;
    const events = new EventSource('/api/events');
    events.onopen=()=>{if(hadConnection.current)void refreshFromServer();hadConnection.current=true};
    events.onmessage = (packet) => {
      const event = JSON.parse(packet.data);
      if(event.chatId && event.chatId!==activeIdRef.current && !['chats_changed','memory_changed'].includes(event.type))return;
      if(event.type==='task_changed'){
        const t=event.task;
        if(t.source==='control')return;
        if(t.source==='web'&&t.chatId&&t.requestId){
          try {
            const record=readPendingSend(t.chatId);
            if(record&&record.requestId===t.requestId){
              setDraft(current=>current===record.draftText?'':current,record.chatId);
              forgetDelivery(record);setRetry(null,record.chatId);
              if(activeIdRef.current===record.chatId)setDeliveryNote('');
            }
          }catch{ /* keep a durable marker if this storage read fails */ }
        }
        if(t.chatId===activeIdRef.current&&['queued','preparing','running'].includes(t.status)){
          if(!taskId.current||t.status!=='queued')taskId.current=t.id;
          if(t.status==='queued'&&taskId.current===t.id){setActivity('Queued');setBusy(true);setLiveChatId(t.chatId)}
        }
        if(t.id===taskId.current&&['interrupted','cancelled','completed','partial','failed'].includes(t.status)){
          taskId.current='';setBusy(false);setActivity('');setQueuedSends([]);
          if(t.status==='interrupted'||t.status==='failed')setError(t.reason||t.status);
        }
        return;
      }
      if(event.taskId&&event.type==='agent_start')taskId.current=event.taskId;
      if (event.type === 'web_model_status') {
        setModels((old) => old.map((item) => item.id === event.model ? { ...item, starting: ['starting', 'loading'].includes(event.status), ready: event.status === 'ready' ? true : item.ready, startupMessage: event.message } : item));
        if (['starting', 'loading'].includes(event.status)) setActivity(event.message || 'Starting Unbound v3…');
      }
      if (event.type === 'agent_start') { setLiveChatId(event.chatId || ''); setBusy(true); setLiveSince(Date.now()); setLiveText(''); setLiveThinking(''); setLiveTools([]); setLiveSegments([]); setChanges([]); setActivity('Working on your response…'); }
      if (event.chatId && activeIdRef.current && event.chatId !== activeIdRef.current && ['message_update', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'work_progress'].includes(event.type)) return;
      if (event.type === 'message_update') {
        const delta = event.assistantMessageEvent;
        if (delta?.type === 'text_delta') { if (delta.delta?.trim() && !stickRef.current) setNewReply(true); setLiveText((old) => old + delta.delta); appendLiveText('text', delta.delta); }
        if (delta?.type === 'thinking_delta') { setLiveThinking((old) => old + delta.delta); appendLiveText('thinking', delta.delta); setActivity('Reasoning…'); }
      }
      if (event.type === 'tool_execution_start') {
        setActivity(`Using ${event.toolName}…`);
        setLiveTools((old) => [...old.filter((tool) => tool.id !== event.toolCallId), { id: event.toolCallId, name: event.toolName, status: 'Running', result: argumentText(event.args) }]);
        setLiveSegments((old) => [...old.filter((seg) => !(seg.kind === 'tool' && seg.tool.id === event.toolCallId)), { kind: 'tool', tool: { id: event.toolCallId, name: event.toolName, status: 'Running', result: argumentText(event.args) } }]);
      }
      if (event.type === 'tool_execution_update') { setLiveTools((old) => old.map((tool) => tool.id === event.toolCallId ? { ...tool, result: argumentText(event.partialResult) } : tool)); setLiveSegments((old) => old.map((seg) => seg.kind === 'tool' && seg.tool.id === event.toolCallId ? { kind: 'tool', tool: { ...seg.tool, result: argumentText(event.partialResult) } } : seg)); }
      if (event.type === 'tool_execution_end') {
        setActivity('Reading local tool result…');
        setLiveTools((old) => old.map((tool) => tool.id === event.toolCallId ? { ...tool, status: event.isError ? 'Failed' : 'Done', result: argumentText(event.result) } : tool));
        setLiveSegments((old) => old.map((seg) => seg.kind === 'tool' && seg.tool.id === event.toolCallId ? { kind: 'tool', tool: { ...seg.tool, status: event.isError ? 'Failed' : 'Done', result: argumentText(event.result) } } : seg));
        if (['write', 'edit'].includes(event.toolName)) fetch('/api/changes?chatId='+encodeURIComponent(event.chatId)).then((response) => response.json()).then(rows=>{if(activeIdRef.current===event.chatId&&Array.isArray(rows))setChanges(rows)}).catch(() => {});
      }
      if (event.type === 'work_progress' && event.phase && !['idle', 'complete'].includes(event.phase)) setActivity((current) => event.phase === 'tool' ? current : `${event.phase[0].toUpperCase()}${event.phase.slice(1)}…`);
      if (event.type === 'agent_settled') {
        setBusy(false); setActivity(''); setLiveChatId(''); setQueuedSends([]);
        void refreshFromServer();
      }
      if (event.type === 'chats_changed') {
        // The desktop window changed the shared chats (new chat, rename,
        // a finished turn, a delete). Refresh now unless a web turn is in
        // flight — then the settled refresh below picks it up.
        if (busyRef.current) { pendingChatsRef.current = true; return; }
        void refreshFromServer();
      }
      if (event.type === 'memory_changed') {
        window.dispatchEvent(new CustomEvent('ramo-memory-changed'));
      }
      if (event.type === 'worker_exit') { setBusy(false); setQueuedSends([]); setError('The local Ramo worker disconnected. Restart the web server.'); }
    };
    events.onerror = () => {setActivity('Reconnecting to Ramo…');checkPhoneSession()};
    return () => events.close();
  }, [authorized]);
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const release = () => {
      if (node.scrollHeight <= node.clientHeight + 24) return;
      stickRef.current = false;
      setShowJump(true);
    };
    const handleScroll = () => {
      // Stuck to the bottom only while the reader actually is at the bottom:
      // scrolling up (even slightly, while text streams in) releases the
      // stick immediately instead of snapping back on the next token.
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
      stickRef.current = distance <= 24;
      setShowJump(distance > 24);
      if (stickRef.current) setNewReply(false);
    };
    // Touch drags and wheel-up often reach the pinning effect before a
    // scroll event fires, so release on the gesture itself.
    const handleWheel = (event: WheelEvent) => { if (event.deltaY < 0) release(); };
    let lastTouchY = 0;
    const handleTouchStart = (event: TouchEvent) => { interactingRef.current = true; lastTouchY = event.touches[0]?.clientY ?? 0; };
    const handleTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? lastTouchY;
      if (y > lastTouchY + 2) release();
      lastTouchY = y;
    };
    const handleTouchEnd = () => { interactingRef.current = false; };
    node.addEventListener('scroll', handleScroll, { passive: true });
    node.addEventListener('wheel', handleWheel, { passive: true });
    node.addEventListener('touchstart', handleTouchStart, { passive: true });
    node.addEventListener('touchmove', handleTouchMove, { passive: true });
    node.addEventListener('touchend', handleTouchEnd, { passive: true });
    node.addEventListener('touchcancel', handleTouchEnd, { passive: true });
    handleScroll();
    return () => {
      node.removeEventListener('scroll', handleScroll);
      node.removeEventListener('wheel', handleWheel);
      node.removeEventListener('touchstart', handleTouchStart);
      node.removeEventListener('touchmove', handleTouchMove);
      node.removeEventListener('touchend', handleTouchEnd);
      node.removeEventListener('touchcancel', handleTouchEnd);
      interactingRef.current = false;
    };
  }, [page]);
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    // Never trust a stale stick flag: measure where the reader is now, and
    // never pin while their finger is on the transcript.
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    if (distance > 24) { stickRef.current = false; return; }
    if (stickRef.current && !interactingRef.current) node.scrollTop = node.scrollHeight;
  }, [messages, liveSegments, busy]);
  useEffect(() => {
    if (loading) return;
    const replies = messages.filter(message => message.role === 'assistant' && message.entryId && message.text.trim());
    const id = replies.at(-1)?.entryId;
    const previous = lastReply.current;
    if (id && previous?.chatId === activeId && id !== previous.id &&
        (!previous.id || replies.some(reply => reply.entryId === previous.id)) && !stickRef.current) {
      setNewReply(true);
    }
    lastReply.current = { chatId: activeId, id };
  }, [messages, activeId, loading]);
  useEffect(() => { const node = inputRef.current; if (node) { node.style.height = 'auto'; node.style.height = `${Math.min(node.scrollHeight, 132)}px`; } }, [draft]);
  useEffect(() => {
    if (!chatQuery.trim()) { setChatSearchIds(null); return; }
    let alive = true;
    const timer = window.setTimeout(() => {
      fetch(`/api/chat/search?q=${encodeURIComponent(chatQuery)}`).then((response) => response.json())
        .then((data: { ids?: string[] }) => { if (alive) setChatSearchIds(new Set(data.ids || [])); })
        .catch(() => { if (alive) setChatSearchIds(new Set()); });
    }, 200);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [chatQuery]);

  const applyChat = useCallback((data: { activeId?: string; chat?: Chat; messages?: Message[]; context?: ContextState; compaction?: { count: number } | null; live?: LivePayload | null }) => {
    const id=data.chat?.id||data.activeId;
    if(id){activeIdRef.current=id;setActiveId(id);setNewChatDraft(false)}
    taskId.current='';setActivity('');setBusy(false);setLiveChatId('');setQueuedSends([]);
    if (data.chat) { setActiveId(data.chat.id); setChats((old) => [data.chat!, ...old.filter((chat) => chat.id !== data.chat!.id)]); }
    setMessages(data.messages || []); if (data.context) setContext(data.context); if (data.compaction !== undefined) setCompactionCount(data.compaction?.count || 0);
    setChanges([]); setLiveText(''); setLiveThinking(''); setLiveTools([]); setLiveSegments([]); setPage('chat'); setDrawer(false); setChatMenu(null); setError('');
    stickRef.current = true; setShowJump(false); setNewReply(false);
    if ((data as { live?: LivePayload | null }).live) applyLive((data as { live?: LivePayload | null }).live);
  }, []);
  const newChat = () => {
    navigation.current++;
    const text=savedDraftText();
    configure(text ? readDraftRoute(text) : {model:model?.id || defaultModel?.id || '',mode:'assistant',thinking:'on',memoryIsolation:false},text);
    applyChat({activeId:'__draft',messages:[]});setNewChatDraft(true);
  };
  const selectChat = async (id:string)=>{
    const seq=++navigation.current;
    try{const data=await post('/api/chat/select',{id});if(seq===navigation.current)applyChat(data)}
    catch(reason){if(seq===navigation.current)setError(errorText(reason))}
  };
  const updateSettings = async (changes: Partial<Chat>) => {
    if(newChatDraft){configure({...routeRef.current,...changes} as DraftRoute, draft);setError('');return}
    try { const data = await post('/api/settings', {chatId:active?.id,expectedRevision:active?.revision||0,...changes}); setChats((old) => old.map((chat) => chat.id === data.chat.id ? data.chat : chat)); if (data.state) applyChat(data); setError(''); }
    catch (reason) { setError(errorText(reason)); }
  };
  const openChatSettings = () => {
    settingsScroll.current = { chatId: activeId, top: scrollRef.current?.scrollTop ?? 0 };
    setWorkspaceMode(active?.mode === 'project' ? 'project' : 'assistant');
    setWorkspacePath(active?.cwd || '');
    setPage('chat-settings');
  };
  const applyWorkspace = async () => {
    const projectPath = workspacePath.trim();
    if (workspaceMode === 'project' && !projectPath) return;
    await updateSettings({ mode: workspaceMode, cwd: workspaceMode === 'project' ? projectPath : '' });
  };
  const chatMetadata = async (id: string, changes: { pinned?: boolean; archived?: boolean }) => {
    try { const data = await post('/api/chat/meta', { id, ...changes }); setChats(data.chats); }
    catch (reason) { setError(errorText(reason)); }
  };
  const deleteChat = async (id = active?.id) => {
    if (!id) return;
    const target = chats.find((chat) => chat.id === id);
    if (!target) return;
    const clearingMain = target.id === 'main';
    const confirmed = await confirmAction({
      title: clearingMain ? 'Clear this conversation?' : 'Delete this chat?',
      description: '“' + target.title + '” and its messages will be removed.',
      accept: clearingMain ? 'Clear conversation' : 'Delete chat',
      danger: true,
    });
    if (!confirmed) return;
    try { const data = await post('/api/chat/delete', { id,selectedId:activeIdRef.current }); setDraft('', id); if(id===activeIdRef.current)applyChat(data); setChats(data.chats); }
    catch (reason) { setError(errorText(reason)); }
  };
  const reviseMessage = async (target: MessageAction, action: 'edit' | 'delete', text?: string) => {
    const revision = navigation.current;
    const data = await post('/api/chat/message', { chatId: target.chatId, entryId: target.message.entryId,
      expectedText: target.message.text, action, text });
    if (revision !== navigation.current || target.chatId !== activeIdRef.current) return;
    setMessages(data.messages);
    if (data.context) setContext(data.context);
    setCompactionCount(data.compaction?.count || 0);
  };
  function forgetDelivery(record:PendingSend){
    try { clearPendingSend(record); }
    catch { if(activeIdRef.current===record.chatId)setDeliveryNote('Delivery was resolved, but this browser could not clear its saved marker.'); }
    bumpDelivery(n=>n+1);
  }
  async function lookupDelivery(record:PendingSend):Promise<Delivery|null>{
    const response=await fetch('/api/chat/delivery?'+new URLSearchParams({chatId:record.chatId,requestId:record.requestId}),{cache:'no-store'});
    if(!response.ok)throw new Error('Could not check whether the message arrived.');
    const result=await response.json();
    if(!result||!Object.hasOwn(result,'task'))throw new Error('The PC did not confirm delivery status.');
    return result.task;
  }
  async function receivedRestored(record:PendingSend, task:Delivery){
    // Do not clear text the user edited while this message was outstanding.
    setDraft(current=>current===record.draftText?'':current,record.chatId);
    forgetDelivery(record);
    if(activeIdRef.current!==record.chatId)return;
    const running=['queued','preparing','running','cancelling'].includes(task.status);
    setDeliveryNote('');
    taskId.current=running?task.id:'';
    setBusy(running);setLiveChatId(running?record.chatId:'');setActivity(running?'Message received':'');
    if(!running){
      await refreshFromServer();
      if(activeIdRef.current===record.chatId&&['failed','interrupted','cancelled'].includes(task.status))
        setError(task.reason||'The previous turn did not finish. Review the conversation before sending again.');
    }
  }
  async function recoverDelivery(record:PendingSend, action:'check'|'retry'|'discard'='check'){
    if(activeSends.current.has(record.requestId))return;
    activeSends.current.add(record.requestId);
    if(activeIdRef.current===record.chatId)setDeliveryNote('Checking delivery…');
    try{
      if (record.queue==='steer') {
        if(action==='discard'){
          // Steering modifies an existing turn; it has no separate receipt.
          // It is never replayed. Preserve any text entered after the send.
          setDraft(current=>current===record.draftText?'':current,record.chatId);
          forgetDelivery(record);setDeliveryNote('');
        }else setDeliveryNote('The steering instruction may already have reached the running turn. Check the response; it won’t be sent again automatically.');
        return;
      }
      const prior=await lookupDelivery(record);
      if(prior){await receivedRestored(record,prior);return;}
      if(action==='discard'){
        const outcome=await post('/api/chat/discard-unreceived',{chatId:record.chatId,requestId:record.requestId});
        if(outcome.task){await receivedRestored(record,outcome.task);return;}
        if(outcome.discarded!==true)throw new Error('The PC did not confirm the old send was discarded.');
        forgetDelivery(record);setDeliveryNote('');
        if(activeIdRef.current===record.chatId&&record.attached)setError('The old send was not received. Reattach the files before sending again.');
        return;
      }
      const replay=replayTextSend(record);
      if(action==='retry'&&replay){
        const result=await post('/api/chat',replay);
        await receivedRestored(record,{id:'',status:'completed'});
        if(result.chat&&activeIdRef.current===record.chatId){
          setMessages(result.messages||[]);if(result.context)setContext(result.context);
          setChats(old=>old.map(c=>c.id===result.chat.id?result.chat:c));
        }
        return;
      }
      if(activeIdRef.current===record.chatId)setDeliveryNote(record.attached
        ? 'No receipt yet. Files are not saved across a refresh. Check again or discard this attempt before reattaching.'
        : 'No receipt yet. You can retry this same send, or discard the attempt before starting a new one.');
    }catch(reason){
      if(activeIdRef.current===record.chatId)setDeliveryNote(errorText(reason)+' The send is still saved.');
    }finally{activeSends.current.delete(record.requestId);}
  }
  useEffect(()=>{
    const onStorage=(e:StorageEvent)=>{if(e.key===null||e.key===pendingSendKey(activeIdRef.current))bumpDelivery(n=>n+1);};
    window.addEventListener('storage',onStorage);
    return ()=>window.removeEventListener('storage',onStorage);
  },[]);
  useEffect(()=>{
    setDeliveryNote('');
    if(authorized&&!loading&&pendingSend&&!retries&&!activeSends.current.has(pendingSend.requestId))void recoverDelivery(pendingSend);
    // Reconcile the saved ID on reload, selection, reauthorization or a cross-tab update.
  },[activeId, authorized, loading, deliveryEpoch]);
  const send = async () => {
    const destinationChat = active;
    const rawDraft = draft;
    const text = rawDraft.trim(); if ((!text && !images.length && !videos.length && !documentFile) || preparing) return;
    if(!destinationChat||pendingNew.current||retries)return;
    if(deliveryStorageError){setError('This browser could not safely record a send. No message was sent.');return;}
    try { if(readPendingSend(destinationChat.id))return; }
    catch { setError('This browser could not safely record a send. No message was sent.');return; }
    const queued=busy&&liveChatId===destinationChat.id;
    if(queued&&queue==='steer'&&(images.length||videos.length||documentFile))return setError('Steering accepts text only.');
    let materializedId = '';
    if (newChatDraft) {
      if (!destinationChat.model || !models.some(row=>row.id===destinationChat.model)) {
        setError('Your draft is still here. Choose a model in Chat settings and review its workspace and memory before sending.');
        return;
      }
      const seq=++navigation.current;pendingNew.current=true;
      try{
        const created=await post('/api/chat/new',{...draftSettings,model:destinationChat.model});
        if(seq!==navigation.current)return;
        applyChat(created);materializedId=created.chat.id;
        if (savedDraftText()===rawDraft) discardDraftRoute();
      }catch(reason){setError(errorText(reason));return}finally{pendingNew.current=false}
    }
    const destination=materializedId||destinationChat.id;
    if (materializedId && rawDraft) {
      setDraft(rawDraft, destination);
      setDraft(current => current === rawDraft ? '' : current, '__draft');
    }
    const requestId=Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    const sentImages=images, sentDocument=documentFile,sentVideos=videos;
    const record:PendingSend={chatId:destination,requestId,draftText:rawDraft,expectedRevision:destinationChat.revision||0,
      attached:!!(sentImages.length||sentVideos.length||sentDocument),...(queued?{queue}:{})};
    try {
      if(!rememberPendingSend(record)){ bumpDelivery(n=>n+1);return; }
    }catch{
      setError('This browser could not safely record a send. No message was sent.');return;
    }
    activeSends.current.add(requestId);
    // Synchronous journal write must precede both the HTTP request and UI changes.
    bumpDelivery(n=>n+1);
    const finishDraft = beginSend(destination);
    const optimistic: Message = { role: 'user', text: text || (documentFile ? `Read ${documentFile.name}` : videos.length ? 'Describe the attached video.' : 'Describe the attached image.'), at: Date.now(), images:sentImages, attachments: sentDocument ? [{ name: sentDocument.name, originalCharacters: 0, truncated: false, convertedBy: '', ocrUsed: false }] : sentVideos.map((video) => ({ name: video.name, originalCharacters: 0, truncated: false, convertedBy: '', ocrUsed: false })) };
    if (!queued) setMessages((old) => [...old, optimistic]);
    setDocumentFile(null,destinationChat.id);setImages([],destinationChat.id);setVideos([],destinationChat.id);
    if (!queued) { setBusy(true); setLiveText(''); setLiveThinking(''); setLiveTools([]); setLiveSegments([]); setLiveChatId(destination); }
    setActivity(queued ? 'Queuing follow-up…' : 'Connecting to the selected model…'); setError('');
    if (queued) setQueuedSends(old=>[...old,{mode:queue,text}]);
    // Keep the same payload and request ID until acceptance is known. A
    // response can be lost after the gateway has already started the turn.
    const payload = { chatId:destination,taskId:taskId.current,requestId,expectedRevision:destinationChat.revision||0,text, images: sentImages.map(({ data, mimeType }) => ({ data, mimeType })), videos: sentVideos.map(({ data, mimeType, name }) => ({ data, mimeType, name })), document: sentDocument, queue: queued ? queue : undefined };
    const reconcile = () => payload.queue === 'steer' ? Promise.resolve(null) : lookupDelivery(record);
    const recovered = async (task: {id:string;status:string;reason?:string}) => {
      finishDraft(true);forgetDelivery(record);setRetry(null,destination);
      if (activeIdRef.current!==destination)return;
      const inProgress = ['queued','preparing','running','cancelling'].includes(task.status);
      taskId.current = inProgress ? task.id : '';
      setBusy(inProgress);
      setLiveChatId(inProgress ? destination : '');
      setActivity(inProgress ? 'Message received' : '');
      setError(['failed','interrupted','cancelled'].includes(task.status) ? (task.reason || 'The turn did not finish. Check the conversation before sending again.') : '');
      if (!inProgress) await refreshFromServer();
    };
    const definitiveFailure = (reason:unknown) => {
      forgetDelivery(record);setRetry(null,destination);
      if (queued && activeIdRef.current===destination) setQueuedSends(items=>items.filter(item=>item.text!==text || item.mode!==queue));
      finishDraft(false);setDocumentFile(old=>old||sentDocument,destination);setImages(old=>old.length?old:sentImages,destination);setVideos(old=>old.length?old:sentVideos,destination);
      if(activeIdRef.current===destination){setError(errorText(reason));setMessages(old=>old.filter(m=>m!==optimistic))}
    };
    let sending = false;
    const deliver = async (retry = false) => {
      if (sending) return;
      sending = true;activeSends.current.add(requestId);
      try {
        if (retry) { const prior = await reconcile(); if (prior) { await recovered(prior); return; } }
        const data = await post('/api/chat', payload);
        finishDraft(true);forgetDelivery(record);setRetry(null,destination);
        if(activeIdRef.current!==destination)return;
        if (data.messages) {setMessages(data.messages);if(data.context)setContext(data.context);setCompactionCount(data.compaction?.count||0)}
        setChats(old=>old.map(c=>c.id===data.chat.id?data.chat:c));
        setError('');
      } catch(reason) {
        try{if(readPendingSend(destination)?.requestId!==record.requestId)return;}catch{ /* retain visible recovery on storage failure */ }
        let checked=false;let prior:Delivery|null=null;
        try{prior=await reconcile();checked=true;}catch{ /* an unavailable receipt is not an absent receipt */ }
        if(prior)await recovered(prior);
        else if(reason instanceof ApiResponseError&&checked)definitiveFailure(reason);
        else if(payload.queue==='steer'){
          finishDraft(false);
          if(activeIdRef.current===destination)setDeliveryNote('The steering instruction may have arrived. Check the running response; Ramo will not replay it.');
        }else{
          setRetry(() => () => deliver(true),destination);
          if(activeIdRef.current===destination)setError('Connection lost. Check delivery before sending again.');
        }
      } finally {
        sending = false;activeSends.current.delete(requestId);
        if(activeIdRef.current===destination&&!queued&&!taskId.current){setBusy(false);setLiveText('');setLiveThinking('');setLiveTools([]);setLiveSegments([]);setActivity('')}
      }
    };
    await deliver();
  };
  const abort=async()=>{try{await post('/api/abort',{taskId:taskId.current});setActivity('Stopping…')}catch(reason){setError(errorText(reason))}};
  const attach = async (files: FileList | null) => {
    if (!files?.length || busy) return;
    setPreparing(true); setError('');
    try {
      const selected = Array.from(files);
      const isVideo = (file: File) => file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(file.name);
      const videoFiles = selected.filter(isVideo);
      const read = (file: File) => new Promise<ImageAttachment>((resolve, reject) => {
        if (file.size > 40 * 1024 * 1024) return reject(new Error(`${file.name} is larger than 40 MB.`));
        const reader = new FileReader(); reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
        reader.onload = () => resolve({ data: String(reader.result).split(',')[1], mimeType: file.type || 'application/octet-stream', name: file.name }); reader.readAsDataURL(file);
      });
      if (videoFiles.length) {
        if (selected.length !== videoFiles.length) throw new Error('Attach videos on their own.');
        if (images.length || documentFile) throw new Error('Remove the current attachments before attaching a video.');
        if (videos.length + videoFiles.length > 2) throw new Error('Attach at most two videos.');
        for (const file of videoFiles) if (file.size > 25 * 1024 * 1024) throw new Error(`${file.name} is larger than the 25 MB video limit.`);
        const prepared = await Promise.all(videoFiles.map(read));
        setVideos((old) => [...old, ...prepared]);
        return;
      }
      const nonImages = selected.filter((file) => !file.type.startsWith('image/'));
      if (nonImages.length > 1) throw new Error('Attach one document at a time.');
      if (nonImages.length && nonImages.length !== selected.length) throw new Error('Choose a document or photos, not both. No files were attached.');
      if (!nonImages.length && images.length + selected.length > 4) throw new Error('Attach at most four photos. No photos were added.');
      if (nonImages.length && images.length) throw new Error('Remove the images before attaching a document.');
      if (nonImages.length && documentFile) throw new Error('Remove the current document first.');
      const imageFiles = nonImages.length ? [] : selected.slice(0, 4 - images.length);
      if (nonImages.length && nonImages[0].size > 40 * 1024 * 1024) throw new Error(`${nonImages[0].name} is larger than 40 MB.`);
      if (nonImages.length) setDocumentFile(await read(nonImages[0]));
      else { const prepared = await Promise.all(imageFiles.map(read)); setImages((old) => [...old, ...prepared]); }
    } catch (reason) { setError(errorText(reason)); }
    finally { setPreparing(false); if (fileRef.current) fileRef.current.value = ''; }
  };

  return <div className="web-shell">
    <header className="web-header">
      {page !== 'chat' ? <button className="web-icon-button web-menu-chip" aria-label="Back to chat" onClick={() => setPage('chat')}><Icon name="back" /></button> : <button className="web-icon-button web-menu-chip" aria-label="Open navigation" onClick={() => setDrawer(true)}><Icon name="menu" /></button>}
      {page === 'chat' ? <div className="web-chat-title"><span>{!newChatDraft&&messages.length&&active?.title ? active.title : 'Ramo'}</span></div>
        : <div className="web-header-title"><strong>{{settings:'Settings','chat-settings':'Chat settings',browser:'Browser',memory:'Memory',feed:'Feed',sessions:'Tasks'}[page] || 'Ramo'}</strong></div>}

      {page === 'chat' && <CoreReadout reading={core} open={coreOpen} onToggle={() => setCoreOpen(!coreOpen)} />}
      {page === 'chat' && <button type="button" className="web-icon-button web-menu-chip" aria-label="Chat settings" onClick={openChatSettings}><Icon name="more" /></button>}
      {page !== 'chat' ? <span className="web-header-spacer" /> : null}
    </header>

    {drawer && <div className="web-drawer-backdrop" onClick={() => { setDrawer(false); setChatMenu(null); }}>
      <aside className="web-drawer" onClick={event => {
        event.stopPropagation();
        if (!(event.target instanceof Element && event.target.closest('[data-chat-actions]'))) setChatMenu(null);
      }} onKeyDown={event => {
        if (event.key === 'Escape' && chatMenu) {
          event.stopPropagation();
          event.currentTarget.querySelector<HTMLButtonElement>('.web-chat-more[aria-expanded="true"]')?.focus();
          setChatMenu(null);
        }
      }}>
      <div className="web-drawer-brand"><strong>Ramo</strong><button className="web-icon-button" aria-label="Close navigation" onClick={() => setDrawer(false)}><Icon name="close" /></button></div>
      <div className="web-section-label web-drawer-section">Chats</div>
      <div className="web-segmented web-chat-tabs"><button aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>Chats</button><button aria-pressed={showArchived} onClick={() => setShowArchived(true)}>Archived</button></div>
      <div className="web-chat-list">
        {chats.filter(chat => !!chat.archived === showArchived && (!chatQuery || chat.title.toLowerCase().includes(chatQuery.toLowerCase()) || chatSearchIds?.has(chat.id)))
          .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updated - a.updated)
          .map(chat => <div key={chat.id}>
            <div className={'web-chat-row' + (!newChatDraft && chat.id === activeId ? ' active' : '')}>
              <button className="web-chat-open" onClick={() => void selectChat(chat.id)}>
                <Icon name="chat" /><span><strong>{chat.pinned ? '★ ' : ''}{chat.title}</strong>
                  <small>{timeLabel(chat.updated)} · {shortModel(models.find(item => item.id === chat.model))}</small></span>
              </button>
              <button type="button" className="web-icon-button web-chat-more" data-chat-actions
                aria-label={'Actions for ' + chat.title} aria-expanded={chatMenu === chat.id}
                onClick={() => setChatMenu(chatMenu === chat.id ? null : chat.id)}><Icon name="more" /></button>
            </div>
            {chatMenu === chat.id && <div className="web-chat-actions" role="group" aria-label={'Actions for ' + chat.title} data-chat-actions>
              <button type="button" onClick={() => { void chatMetadata(chat.id, { pinned: !chat.pinned }); setChatMenu(null); }}>{chat.pinned ? 'Unpin' : 'Pin'}</button>
              <button type="button" onClick={() => { void chatMetadata(chat.id, { archived: !chat.archived }); setChatMenu(null); }}>{chat.archived ? 'Restore chat' : 'Archive'}</button>
              <button type="button" className="web-danger" onClick={() => void deleteChat(chat.id)}>{chat.id === 'main' ? 'Clear conversation' : 'Delete chat'}</button>
            </div>}
          </div>)}
      </div>
      <div className="web-drawer-bottom">
        <button className="web-drawer-gear" aria-label="Settings" onClick={() => { setPage('settings'); setDrawer(false); }}><Icon name="settings" /></button>
        <label className="web-drawer-search"><Icon name="search" /><input value={chatQuery} onChange={(event) => setChatQuery(event.target.value)} placeholder="Search" aria-label="Search chats" spellCheck={false} /></label>
        <button className="web-drawer-compose" aria-label="New chat" onClick={newChat}><Icon name="plus" /></button>
      </div>
    </aside></div>}

    {page === 'chat' ? <>
      {coreOpen && <Core {...core} />}
      <main className="web-transcript" ref={scrollRef} onClick={copyCodeBlock}>
        {!messages.length && !busy && !liveText && <ChatWelcome recent={chats.filter(chat=>!chat.archived&&chat.id!==activeId)
          .sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||b.updated-a.updated).slice(0,3)
          .map(chat=>({id:chat.id,title:chat.title,date:timeLabel(chat.updated)}))} onOpen={id=>void selectChat(id)} />}
        {turns.map(turn => {
          const question = turn.messages[0]?.role === 'user' ? turn.messages[0] : undefined;
          const renderMessage = (message: Message, index: number) => <MessageView
            key={message.entryId || message.at + '-' + index} message={message}
            onActions={message.entryId && !busy ? trigger => setMessageAction({chatId:activeId,message,trigger}) : undefined} />;
          return <React.Fragment key={turn.key}>
            {question && renderMessage(question, 0)}
            <SavedActivity steps={turn.activity} />
            {turn.messages.slice(question ? 1 : 0).map((message, index) => renderMessage(message, index + (question ? 1 : 0)))}
          </React.Fragment>;
        })}
        {messageAction && messageAction.chatId === activeId && <MessageActions target={messageAction}
          close={() => setMessageAction(null)} revise={(action, text) => reviseMessage(messageAction, action, text)} />}
        {!!changes.length && <div className="web-file-cards">{changes.map((change) => { const name = change.path.split(/[\\/]/).pop() || change.path; const relative = change.path.split(/[\\/]assistant[\\/]/).pop() || name; return <a key={change.path} href={`/api/file?path=${encodeURIComponent(relative)}`} download><Icon name="file" /><span><strong>{name}</strong><small>Created or changed in this turn · Download</small></span></a>; })}</div>}
        {busy && (!liveChatId || liveChatId === active?.id) && <article className="web-message assistant live">
          <ActivityStrip segments={liveSegments} fallbackTools={liveTools} fallbackThinking={liveThinking} modelLabel={shortModel(model)} elapsedMs={liveSince ? nowTick - liveSince : 0} fallback={activity} />
          {liveSegments.length ? liveSegments.map((segment, index) => segment.kind === 'text'
            ? <div key={index} className="web-message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(segment.text) }} />
            : null)
            : !!liveText && <div className="web-message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(liveText) }} />}
        </article>}
        {showJump && <button className="web-jump-to-latest" onClick={() => {
          stickRef.current = true; setShowJump(false); setNewReply(false);
          const node = scrollRef.current;
          if (node) node.scrollTop = node.scrollHeight;
        }}><Icon name="back" />{newReply ? 'New message' : 'Jump to latest'}</button>}
        {error && <div className="web-notice" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss">×</button></div>}
      </main>
      <footer className="web-composer-wrap">
        {retries && <button className="web-action-link" onClick={() => void retries()}>Check delivery and retry</button>}
        {pendingSend&&!retries&&!activeSends.current.has(pendingSend.requestId)&&<div className="web-delivery-recovery">
          <button className="web-action-link" onClick={()=>void recoverDelivery(pendingSend)}>Check delivery</button>
          {replayTextSend(pendingSend)&&<button className="web-action-link" onClick={()=>void recoverDelivery(pendingSend,'retry')}>Retry same send</button>}
          <button className="web-action-link" onClick={()=>void recoverDelivery(pendingSend,'discard')}>{pendingSend.queue==='steer'?'Dismiss steering notice':'Discard unreceived attempt'}</button>
        </div>}
        {(deliveryNote||deliveryStorageError)&&<p className="web-notice" role="status">{deliveryNote||deliveryStorageError}</p>}
        {queuedSends.length > 0 && <div className="web-queued-list" aria-label="Queued messages">
          <span className="web-queued-head">{queuedSends.length} queued</span>
          {queuedSends.map((item, index) => <span key={`${index}-${item.text.slice(0, 16)}`} className={`web-queued-item ${item.mode}`} title={item.text}>{item.mode === 'steer' ? 'Steer' : 'Queue'} · {item.text}</span>)}
        </div>}
        {!!images.length && <div className="web-attachments">{images.map((image, index) => <span key={index}><img src={`data:${image.mimeType};base64,${image.data}`} alt={image.name} /><button aria-label={`Remove ${image.name}`} onClick={() => setImages((old) => old.filter((_, i) => i !== index))}>×</button></span>)}</div>}
        {documentFile && <div className="web-document-draft"><Icon name="file" /><span>{documentFile.name}</span><button aria-label={`Remove ${documentFile.name}`} onClick={() => setDocumentFile(null)}>×</button></div>}
        {!!videos.length && <div className="web-attachments">{videos.map((video, index) => <div key={index} className="web-document-draft"><Icon name="file" /><span>{video.name}</span><button aria-label={`Remove ${video.name}`} onClick={() => setVideos((old) => old.filter((_, i) => i !== index))}>×</button></div>)}</div>}
        {preparing && <div className="web-document-draft">Reading attachment…</div>}
        <div className="web-composer">
          <input ref={fileRef} hidden type="file" multiple onChange={(event) => attach(event.target.files)} />
          <button className="web-tool-button" aria-label="Attach files" disabled={loading || !active || busy || preparing} onClick={() => fileRef.current?.click()}><Icon name="plus" /></button>
          <textarea ref={inputRef} rows={1} disabled={loading || !active} value={draft} onChange={(event) => { const text=event.target.value; setDraft(text); if(newChatDraft) saveDraftRoute(text,routeRef.current); }} placeholder="Ask Ramo…" aria-label="Ask Ramo" enterKeyHint="send" onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); } }} />
          {busy && (!liveChatId || liveChatId === active?.id) && <button className="web-send stop" aria-label="Stop response" onClick={abort}><Icon name="stop" /></button>}
          <button className="web-send" aria-label={busy ? 'Send follow-up' : 'Send'} disabled={loading || !active || !!pendingSend || !!deliveryStorageError || !!retries || preparing || (!draft.trim() && !images.length && !videos.length && !documentFile)} onClick={() => send()}><Icon name="up" /></button>
        </div>
        {busy && <div className="web-composer-tools"><select className="web-queue" aria-label="Follow-up mode" value={queue} onChange={event=>setQueue(event.target.value as 'follow'|'steer')}><option value="follow">Queue</option><option value="steer">Steer</option></select></div>}
        {model?.starting && <p className="web-composer-caption" role="status">Loading the model…</p>}
      </footer>
    </> : page === 'browser' ? authorized && <AgentBrowser /> : page === 'memory' ? <MemoryPage /> : page === 'feed' ? <FeedPage /> : page === 'sessions' ? <main className="web-settings"><TaskList />{!newChatDraft&&active&&<details><summary>Advanced conversation controls</summary><SessionsPage key={activeId} chatId={activeId} label={targetLabel} onState={(data) => { applyChat(data); if (data.state?.context) setContext(data.state.context); }} onChat={(chat) => setChats((old) => [chat, ...old.filter((item) => item.id !== chat.id)])} onError={setError} /></details>}</main> : page === 'chat-settings' ? <main className="web-settings web-chat-settings" key={activeId}>
      <h1>{newChatDraft ? 'New chat' : active?.title || 'Conversation'}</h1>
      <details className="web-setting-section">
        <summary>Workspace <span>{active?.mode === 'project' && active.cwd ? active.cwd : 'Assistant'}</span></summary>
        <form onSubmit={event => { event.preventDefault(); void applyWorkspace(); }}>
          <div className="web-segmented"><button type="button" aria-pressed={workspaceMode === 'assistant'} onClick={() => setWorkspaceMode('assistant')}>Assistant</button><button type="button" aria-pressed={workspaceMode === 'project'} onClick={() => setWorkspaceMode('project')}>PC project</button></div>
          {workspaceMode === 'project' && <label className="web-field">PC project path<input required value={workspacePath} onChange={event => setWorkspacePath(event.target.value)} /></label>}
          <button type="submit" className="web-action-link" disabled={workspaceMode === 'project' && !workspacePath.trim()}>Apply workspace</button>
        </form>
      </details>
      <details className="web-setting-section"><summary>Model <span>{newChatDraft && !model ? 'Choose a model' : shortModel(model)}</span></summary>
        <div className="web-model-list">{models.map((item) => <button key={item.id} className={item.id === active?.model ? 'selected' : ''} aria-pressed={item.id === active?.model} onClick={() => updateSettings({ model: item.id })}>
          <span className="web-model-radio" /><span className="web-model-copy"><strong>{item.label}</strong></span><i className={item.ready || item.starting ? 'ready' : ''}>{modelState(item)}</i>
        </button>)}</div>
      </details>
      <details className="web-setting-section">
        <summary>Thinking and context</summary>
        <p><strong>Context used</strong> · {context.percent===null ? 'Usage unavailable' :
          Math.round(context.percent)+'% · '+(context.tokens?.toLocaleString()||'—')+' / '+context.contextWindow.toLocaleString()+' tokens'}
          {compactionCount>0&&<small> · {compactionCount} earlier summaries</small>}
        </p>
        <button type="button" className="web-action-link" aria-pressed={active?.thinking!=='off'} onClick={()=>updateSettings({thinking:active?.thinking==='off'?'on':'off'})}>Thinking {active?.thinking==='off'?'off':'on'}</button>
        <section><label className="web-field">Context window<input type="number" min={4096} max={model?.context || 65536} step={1024} defaultValue={active?.contextWindow || model?.context || 65536} key={`${active?.id}-context-${active?.contextWindow || model?.context}`} onBlur={(event) => updateSettings({ contextWindow: Number(event.target.value) })} /></label><label className="web-field">Temperature<input type="number" min={0} max={2} step={0.05} defaultValue={active?.temperature ?? model?.temperature ?? 0.6} key={`${active?.id}-temperature`} onBlur={(event) => updateSettings({ temperature: Number(event.target.value) })} /></label></section>
        {!newChatDraft&&active&&<ResourcesSettings key={activeId} chatId={activeId} onState={(state) => { if (state.context) setContext(state.context); }} />}
      </details>
      <details className="web-setting-section"><summary>Name and memory</summary>
        <section><label><input type="checkbox" checked={!!active?.memoryIsolation} onChange={e=>updateSettings({memoryIsolation:e.target.checked})}/> Isolate from personal memory</label>{active?.scopeReview&&<p>Existing isolated conversation. Review memory sharing before continuing.</p>}<label className="web-field">Conversation name<input onFocus={(event) => event.target.select()} value={active?.title || ''} onChange={(event) => newChatDraft?configure({...routeRef.current,title:event.target.value},draft):setChats((old) => old.map((chat) => chat.id === active?.id ? { ...chat, title: event.target.value } : chat))} onBlur={(event) => updateSettings({ title: event.target.value })} /></label></section>
      </details>
      <details className="web-setting-section"><summary>Model details</summary>
        {model && <p>{model.model}<br />Context limit {model.context.toLocaleString()} tokens<br />{model.detail}</p>}
      </details>
    </main> : <main className="web-settings">
      <details className="web-setting-section"><summary>Computer status</summary><SystemSettings /></details>
      <details className="web-setting-section"><summary>Discord</summary><DiscordSettings /></details>
      <details className="web-setting-section"><summary>Connections</summary><ConnectionsSettings /></details>
      <details className="web-setting-section"><summary>Documents</summary><TextWorkspace /></details>
      <section><div className="web-settings-kicker">APPEARANCE</div><h2>Theme</h2><div className="web-segmented"><button aria-pressed={theme === 'graphite'} onClick={() => setTheme('graphite')}>Graphite</button><button aria-pressed={theme === 'paper'} onClick={() => setTheme('paper')}>Paper</button></div></section>
      <details className="web-setting-section"><summary>Install on your phone</summary>
        {location.protocol === 'http:' && <p>This connection may only support a home-screen shortcut. Use your own HTTPS address if you have configured one, then open this page again.</p>}
        <p>On Android, open Brave’s menu, tap Add to Home screen, then choose Install when available. If Brave only offers Create shortcut, use Chrome’s Install app option for a standalone window.</p>
        <p>On iPhone, use Safari’s Share menu and tap Add to Home Screen.</p>
      </details>
    </main>}

    {error && page !== 'chat' && <div className="web-notice web-floating-notice" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss">×</button></div>}
    {loading && <div className="web-loading"><strong>Ramo</strong><span>Connecting to your PC…</span></div>}
    <nav className="web-bottom-nav" aria-label="Sections">
      {([['chat', 'Chat', 'chat'], ['browser', 'Browser', 'globe'], ['memory', 'Memory', 'memory'], ['sessions', 'Tasks', 'sessions'], ['feed', 'Feed', 'feed']] as const).map(([id, label, icon]) => <button key={id} aria-label={label} aria-current={page === id ? 'page' : undefined} className={page === id ? 'active' : ''} onClick={() => setPage(id)}><Icon name={icon} /><span>{label}</span></button>)}
    </nav>
  </div>;
}

function PhoneSession() {
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const check = useCallback(async () => {
    const revision = ++sequence.current;
    try {
      const state = await readPhoneSession();
      if (revision === sequence.current) { setAuthorized(state.authorized);setNotice(''); }
    } catch (reason) { if (revision === sequence.current) setNotice(errorText(reason)); }
  }, []);
  useEffect(() => {
    void check();
    const refresh = () => { void check(); };
    window.addEventListener('ramo-check-phone-session', refresh);
    return () => window.removeEventListener('ramo-check-phone-session', refresh);
  }, [check]);
  const login = async (event: React.FormEvent) => {
    event.preventDefault();setBusy(true);setNotice('');
    try { const state = await post('/api/phone/session', {code});sequence.current++;setCode('');setAuthorized(state.authorized); }
    catch (reason) { setNotice(errorText(reason)); }
    finally { setBusy(false); }
  };
  // Keep the mounted chat and its pending deliveries intact when a sign-in
  // expires. Hide it while prompting again instead of throwing away drafts.
  const [opened, setOpened] = useState(false);
  useEffect(() => { if (authorized) setOpened(true); }, [authorized]);
  return <>
    {opened && <div hidden={!authorized}><App authorized={!!authorized} /></div>}
    {!authorized && <main className="web-settings">
      <h1>Connect to Ramo</h1>
      {authorized === false ? <form onSubmit={login}>
        <p>Enter the phone access code you set in Ramo on your PC under Settings → Connections.</p>
        <label className="web-field">Phone access code <input type="password" autoComplete="current-password" value={code} onChange={event=>setCode(event.target.value)} /></label>
        <button className="web-action-link" type="submit" disabled={busy || !code.trim()}>{busy ? 'Connecting…' : 'Connect'}</button>
      </form> : <p>Checking connection to your PC…</p>}
      {notice && <p role="alert">{notice}</p>}
      {notice && authorized === null && <button className="web-action-link" onClick={() => void check()}>Try again</button>}
    </main>}
  </>;
}

createRoot(document.getElementById('root')!).render(<RamoDialogProvider><PhoneSession /></RamoDialogProvider>);
if (window.isSecureContext && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch(()=>{});
}
