import { useRamoDialog } from '../dialogs/RamoDialog';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { assistantApi, activeChat, conversationMessages, chatTabTitle, currentModelName, type ChatRecord } from '../lib/chat';
import { useShell } from '../lib/hooks';
import { renderMarkdown } from '../lib/markdown';
import { AsterSvg, ASTER_IDLE_VARS } from '../lib/core';
import { MemoryIsland } from '../memory/MemoryIsland';
import { useContextUsage } from '../lib/context';
import { SetupScreen } from '../setup/SetupScreen';
import { availableModelChoices, matchesModelChoice, refreshApiRegistry } from '../lib/models';
import { ConnectionsSettings } from './ConnectionsSettings';
import { hasChatContent } from '../lib/conversations';
import { readableError } from '../lib/local-errors';

function Shell({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div className="ramo-chat-scroll oc-page-scroll">
      <div className="ramo-reading oc-page">
        <h1 className="oc-page-title">{title}</h1>
        {subtitle && <p className="oc-page-subtitle">{subtitle}</p>}
        {children}
      </div>
    </div>
  );
}

interface KnowledgeRow {
  id?: unknown;
  title?: unknown;
  topic?: unknown;
  content?: unknown;
  summary?: unknown;
  status?: unknown;
  quality_state?: unknown;
  checked_at?: unknown;
  sources?: unknown;
}

function knowledgeDate(at: unknown): string {
  const d = new Date(String(at ?? ''));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function ResearchPage() {
  const { showToast, chatVersion, busy, setPage } = useShell();
  const [topic, setTopic] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const api = assistantApi();

  const [knowledge, setReports]=useState<KnowledgeRow[]>([]);
  const [fault,setFault]=useState('');
  const [researchChatId, setResearchChatId] = useState('');
  const researchApi = api as any;
  const researchChats = (researchApi?.engine?.store?.data?.chats ?? []).filter((chat: ChatRecord) => !chat.archived);
  const target = researchChats.find((chat: ChatRecord) => chat.id === researchChatId);
  const model=researchApi?.variable?.('Research Report Model') || target?.modelId || '';
  useEffect(()=>{
    let alive=true;
    const local=(api as any)?.engine?.store?.data?.knowledge||[];
    const rows=local.filter((r:any)=>r?.title||r?.topic).map((r:any)=>({...r,id:r.id||'legacy-'+(r.checked_at||'')+'-'+(r.title||r.topic),title:r.title||r.topic,content:r.content||r.summary,sources:Array.isArray(r.sources)?r.sources.map((s:any)=>s?.url||s).filter((s:any)=>typeof s==='string'&&/^https?:\/\//.test(s)):[]}));
    setReports(rows);
    (window as any).ramoDesktop?.work.request('reports',{rows}).then((saved:any[])=>{
      if(alive&&Array.isArray(saved)){setReports(saved.sort((a,b)=>String(b.checked_at).localeCompare(String(a.checked_at))));setFault('')}
    }).catch((e:Error)=>{if(alive)setFault(e.message)});
    return ()=>{alive=false};
  },[chatVersion]);

  const start = async (event?: FormEvent) => {
    event?.preventDefault?.();
    const text = topic.trim();
    if (!text || busy || !target) return;
    try {
      await researchApi.selectChatSession(target.id);
      const request = window.RamoApplication.prompt(api, text, { research: true, model: model || undefined });
      setTopic('');
      setPage('home');
      showToast('Research started — watch the activity rows in this chat.');
      void Promise.resolve(request).catch((error) => showToast(error instanceof Error ? error.message : String(error)));
    } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
  };

  return (
    <Shell title="Research">
      <label className="oc-page-field">Research in
        <select value={researchChatId} onChange={event=>setResearchChatId(event.target.value)}>
          <option value="">Choose a conversation</option>
          {researchChats.map((chat: ChatRecord)=><option key={chat.id} value={chat.id}>{chat.title || 'Untitled conversation'}</option>)}
        </select>
      </label>
      {target&&<p className="oc-page-note">{target.pi?.mode==='project'?target.pi.cwd:'Assistant'} · {target.memoryIsolation?'Personal memory off':'Shared memory'}</p>}
      {fault&&<p role="alert">{fault}</p>}
      <form className="oc-page-row" onSubmit={start}>
        <input ref={inputRef} className="oc-page-input" placeholder="Research a topic…" aria-label="Research topic" value={topic} onChange={(event) => setTopic(event.target.value)} />
        <button type="submit" className="oc-shell-button" disabled={busy || !topic.trim() || !target} title={busy ? 'Finish the active request first' : undefined}>Start research</button>
      </form>
      {knowledge.length === 0 ? (
        <div className="oc-research-empty">
          <div className="oc-research-core" aria-hidden="true">
            <AsterSvg vars={ASTER_IDLE_VARS} />
          </div>
          <h2>No saved research yet</h2>
          <p className="oc-page-note">Enter a topic above and choose Start research.</p>
        </div>
      ) : (
        <section className="oc-research-saved" aria-label="Saved research">
          <div className="oc-research-saved-head">
            <h2>Saved research</h2>
            <span className="oc-research-count">{knowledge.length}</span>
          </div>
          <ul className="oc-research-list">
            {knowledge.map((item, index) => {
              const title = String(item?.title ?? item?.topic ?? 'Untitled research');
              const sources = Array.isArray(item?.sources) ? item.sources : [];
              const body = String(item?.content ?? item?.summary ?? '');
              const when = knowledgeDate(item?.checked_at);
              return (
                <li key={String(item?.id ?? index)}>
                  <details className="oc-research-report">
                    <summary>
                      <span className="oc-research-title" title={title}>{title}</span>
                      <span className="oc-research-meta">
                        {String(item.status||'Saved')} · {when}{when ? ' · ' : ''}{sources.length} source{sources.length === 1 ? '' : 's'}
                      </span>
                    </summary>
                    <ul>{sources.map((url:string,i:number)=><li key={i}>{String(url)}</li>)}</ul>
                    <div className="oc-research-body"  dangerouslySetInnerHTML={{ __html: renderMarkdown(body) }} />
                  </details>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </Shell>
  );
}

function AboutDataFolder() {
  const [folder, setFolder] = useState('');
  const [note, setNote] = useState('');
  const computer = window.ramoDesktop?.computer;
  useEffect(() => {
    let alive = true;
    if (computer?.dataFolder) void computer.dataFolder().then((path: string) => {
      if (alive) setFolder(path);
    }).catch((error: unknown) => { if (alive) setNote(readableError(error)); });
    return () => { alive = false; };
  }, [computer]);
  return <section aria-label="Ramo data folder">
    <h2 className="oc-page-h2">Your data</h2>
    <p className="oc-page-note">Chats, settings, and memory live in Ramo’s data folder on this computer. Removing the downloaded app folder does not remove this data. Export important chats before deleting the data folder.</p>
    {folder && <p className="oc-page-note"><code>{folder}</code></p>}
    {computer?.openDataFolder && <button type="button" className="oc-shell-button" onClick={() => {
      setNote('');
      void computer.openDataFolder().catch((error: unknown) => setNote(readableError(error)));
    }}>Open data folder</button>}
    {note && <p className="oc-page-note" role="status">{note}</p>}
  </section>;
}

export function SystemPage() {
  const { confirmAction } = useRamoDialog();
  const { showToast, busy, messages, activeChatId } = useShell();
  const api = assistantApi();
  const theme = String(document.documentElement.dataset.ramoTheme || 'graphite');
  const toggleTheme = () => {
    const next = theme === 'paper' ? 'graphite' : 'paper';
    document.documentElement.dataset.ramoTheme = next;
    try { localStorage.setItem('ramo-theme-v1', next); } catch { /* ignored */ }
  };
  const [ollama, setOllama] = useState('');
  const [modelChoices, setModelChoices] = useState(availableModelChoices);
  const [assistantModel, setAssistantModel] = useState(() => String(window.RamoState?.get?.('Assistant Model') ?? ''));
  const [checkingModels, setCheckingModels] = useState(false);
  const checkOllama = useCallback(async () => {
    setCheckingModels(true);setOllama('Checking models…');
    try {
      const setup=await window.ramoDesktop.setup.get() as {ollamaPort?:number};
      const [result]=await Promise.all([window.ramoDesktop.ollamaModels(setup.ollamaPort),refreshApiRegistry(true)]);
      const inventory=result as {online?:boolean;port?:number;models?:unknown[]};
      setModelChoices(availableModelChoices());
      setOllama(inventory.online
        ? `${inventory.models?.length || 0} models installed in Ollama (port ${inventory.port}).`
        : 'Ollama isn’t responding. Open Ollama and check again, or use a configured cloud model.');
    } catch {
      setOllama('Could not check your models. Try again or open Setup.');
    } finally { setCheckingModels(false); }
  }, []);
  const unloadAllModels = async () => {
    try {
      const result = await window.ramoDesktop.vram?.unloadAll() as { cleared?: { id: string }[] } | undefined;
      const cleared = result?.cleared || [];
      showToast(cleared.length ? `Unloaded: ${cleared.map((item) => item.id).join(', ')}. VRAM frees until the next chat.` : 'No model was loaded — VRAM already free.');
    } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
  };
  const modelSet = (key: string) => (event: { target: { value?: string } }) => {
    try {
      (window.RamoState as unknown as { set?: (k: string, v: string) => void } | undefined)?.set?.(key, String(event.target.value));
      if (key === 'Assistant Model') setAssistantModel(String(event.target.value));
      showToast('Saved.');
    } catch (error) { showToast(String(error)); }
  };
  const [toolAccessValue, setToolAccessValue] = useState(() => String(window.RamoState?.get?.('Tool Access') || 'ask'));
  const setToolAccess = (value: string) => {
    try {
      (window.RamoState as unknown as { set?: (k: string, v: string) => void } | undefined)?.set?.('Tool Access', value);
      setToolAccessValue(value);
      showToast('Saved.');
    } catch (error) { showToast(String(error)); }
  };
  // Voice is opt-in. Status is probed live; enabling installs/starts the
  // local voice engine on demand. The speaker button works regardless of it.
  const [voice, setVoice] = useState<{ enabled: boolean; installed: boolean; installing: boolean; voice: string } | null>(null);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const loadVoice = async () => {
    try {
      const status = await window.ramoDesktop.pocket?.status?.() as { enabled: boolean; installed: boolean; installing: boolean; voice: string } | undefined;
      setVoice(status ?? null);
    } catch { setVoice(null); }
  };
  useEffect(() => { void loadVoice(); }, []);
  const setVoiceEnabled = (enabled: boolean) => {
    setVoiceBusy(true);
    void (async () => {
      try {
        if (enabled) showToast('Starting the local voice — first-time setup can take a few minutes.');
        await window.ramoDesktop.pocket?.settings?.({ enabled });
        await loadVoice();
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      } finally {
        setVoiceBusy(false);
      }
    })();
  };
  const setVoiceName = (name: string) => {
    void (async () => {
      try {
        await window.ramoDesktop.pocket?.settings?.({ voice: name });
        await loadVoice();
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    })();
  };

  // Live hardware telemetry (read-only). Polling continues while page visible.
  const [hw, setHw] = useState<SystemSnapshot | null>(null);
  const [hwBusy, setHwBusy] = useState(true);
  const loadHw = useCallback(async () => {
    try {
      const snap = await (window as unknown as { ramoDesktop?: { computer: { snapshot: () => Promise<SystemSnapshot> } } }).ramoDesktop?.computer?.snapshot?.();
      setHw(snap ?? null);
    } catch {
      setHw(null);
    } finally {
      setHwBusy(false);
    }
  }, []);
  useEffect(() => {
    void loadHw();
    const timer = window.setInterval(() => void loadHw(), 5000);
    return () => window.clearInterval(timer);
  }, [loadHw]);

  const arch = hw?.os?.arch === 'x64' ? 'x86_64' : hw?.os?.arch || '—';
  const bytesToGb = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) ? n / 1073741824 : null);
  const orderedGpus = [...(hw?.gpus ?? [])].sort((a, b) => (a.source === 'NVIDIA driver' ? 0 : 1) - (b.source === 'NVIDIA driver' ? 0 : 1));
  const pct = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(Math.min(100, Math.max(0, n))) : null);
  const gb = (n: number | null) => (n === null ? '—' : n.toFixed(2) + ' GB');
  const osName = !hw?.os ? '—' : hw.os.version || (hw.os.platform === 'win32' ? 'Windows' : hw.os.platform);
  const osVersion = !hw?.os ? '—' : hw.os.release || '—';
  const electronLine = /Electron\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? '45.3.3';

  const [section, setSection] = useState(() => {
    try {
      const saved = localStorage.getItem('ramo-settings-section-v1');
      const valid = ['setup', 'general', 'memory', 'models', 'voice', 'tools', 'session', 'discord', 'connections', 'hardware', 'about'];
      return saved && valid.includes(saved) ? saved : 'general';
    } catch { return 'general'; }
  });
  useEffect(() => { if (section==='models') void checkOllama(); }, [section,checkOllama]);
  const harnessContext = (() => {
    try {
      const value = Number((api as unknown as { harness?: { settings?: () => { context?: number } } } | undefined)?.harness?.settings?.()?.context);
      return Number.isFinite(value) ? value : undefined;
    } catch { return undefined; }
  })();
  const contextInfo = useContextUsage(messages, harnessContext);
  const currentModel = String((window as unknown as { RamoState?: { get?: (k: string) => string } }).RamoState?.get?.('Assistant Model') ?? 'assistant').split('/').pop() ?? 'assistant';
  const chatTitle = String(activeChat()?.title ?? 'Main');
  const ramRequest = (method: string, params?: Record<string, unknown>) => (window as unknown as { RamoRuntime?: { request?: (m: string, p?: Record<string, unknown>) => Promise<unknown> } }).RamoRuntime?.request?.(method, params);
  // Page independence: the Session controls name their target chat on this
  // page and open its kernel session explicitly before acting — they never
  // inherit whichever chat happens to be open in the background.
  const chatList = ((assistantApi()?.engine?.store?.data?.chats ?? []) as ChatRecord[]).filter((c) => !c.archived && hasChatContent(c));
  const [pickedChatId, setPickedChatId] = useState(activeChatId);
  useEffect(() => { setPickedChatId(activeChatId); }, [activeChatId]);
  const [,redraw]=useState(0);
  const pickedChat = chatList.find((c) => c.id === pickedChatId) ?? activeChat();
  const chatLabel = (c: ChatRecord) => `${chatTabTitle(c, c.id)} · ${c.messages?.length || 0} messages${c.id === activeChatId ? ' (open)' : ''}`;
  const ensureChatSession = async (chat: ChatRecord) => {
    try {
      const state = await ramRequest('state',{chatId:chat.id}) as { sessionId?: string } | undefined;
      if (state?.sessionId && chat.pi?.id && state.sessionId === chat.pi.id) return state;
    } catch { /* no kernel session yet: open below */ }
    const isProject = chat.pi?.mode === 'project';
    const cwd = isProject ? String(chat.pi?.cwd || '') : String(await ramRequest('assistantHome') ?? '');
    const history = (chat.messages || []).slice(chat.contextStartIndex || 0).flatMap((m) => [{ role: 'user', content: String(m.user || ''), images: [] }, { role: 'assistant', content: String(m.assistant || '') }]);
    const model = (chat as any).modelId || currentModelName() || String((globalThis as unknown as { __ramoModelRegistry?: Array<{ tier?: string; model?: string }> }).__ramoModelRegistry?.find((p) => p.tier === 'fast')?.model || '');
    if (!model) throw Error('Choose a model first, then branch/compact/export.');
    const result = await ramRequest('open', { chatId:chat.id,cwd, mode: isProject ? 'project' : 'assistant', model, thinking: 'off', sessionId: chat.pi?.id, history, permission: chat.pi?.permission, memoryIsolation: !!(chat as any).memoryIsolation }) as { sessionId?: string; cwd?: string } | undefined;
    chat.pi = { ...chat.pi, id: result?.sessionId || chat.pi?.id, cwd: result?.cwd || cwd, mode: isProject ? 'project' : 'assistant', fingerprint: chat.pi?.fingerprint };
    try { assistantApi()?.engine?.store?.save?.(); } catch { /* store re-saves later */ }
    return result;
  };
  const requirePickedSession = async () => {
    if (!pickedChat) throw Error('Pick a conversation first.');
    await ensureChatSession(pickedChat);
  };
  const pickChat = (id: string) => {
    setPickedChatId(id);
    const chat = chatList.find((c) => c.id === id);
    if (!chat || id === activeChatId) return;
    void (async () => {
      try {
        await (assistantApi() as unknown as { selectChatSession?: (cid: string) => Promise<unknown> })?.selectChatSession?.(id);
        await ensureChatSession(chat);
      } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
    })();
  };
  const [undoPoints, setUndoPoints] = useState<{ id: string; label: string; at: number; files: string[] }[]>([]);
  const loadUndo = useCallback(async () => {
    try {
      const list = await ramRequest('undo_status',{chatId:pickedChatId});
      setUndoPoints(Array.isArray(list) ? list as typeof undoPoints : []);
    } catch { setUndoPoints([]); }
  }, [pickedChatId]);
  useEffect(() => { if (section === 'session') void loadUndo(); }, [section, loadUndo, pickedChatId]);
  const rewind = async (id?: string) => {
    const point = id ? undoPoints.find((entry) => entry.id === id) : undoPoints[0];
    if (!point) { showToast('No undo points in this conversation yet.'); return; }
    if (!await confirmAction({
      title: 'Restore files and rewind?',
      description: 'Restore files from “' + point.label + '”. Later messages will stay in the session tree.',
      accept: 'Restore and rewind',
      danger: true,
    })) return;
    try {
      await requirePickedSession();
      const result = await ramRequest('undo', {chatId:pickedChatId, entryId: point.id });
      const restored = (result as { restored?: string[] } | undefined)?.restored?.length ?? 0;
      showToast(`Restored ${restored} file${restored === 1 ? '' : 's'} and rewound the conversation.`);
      await loadUndo();
    } catch (error) { showToast('Rewind failed: ' + (error instanceof Error ? error.message : String(error))); }
  };
  const compactNow = async () => {
    try {
      showToast('Compacting…');
      await requirePickedSession();
      await ramRequest('compact',{chatId:pickedChatId});
      showToast('Context compacted. The full saved session remains.');
    } catch (error) { showToast('Compaction failed: ' + (error instanceof Error ? error.message : String(error))); }
  };
  const branchNow = async () => {
    try {
      await requirePickedSession();
      await ramRequest('fork',{chatId:pickedChatId});
      showToast('Conversation branched.');
    } catch (error) { showToast('Branch failed: ' + (error instanceof Error ? error.message : String(error))); }
  };
  const exportSession = async () => {
    try {
      await requirePickedSession();
      await ramRequest('exportFile',{chatId:pickedChatId});
    } catch (error) { showToast('Export failed: ' + (error instanceof Error ? error.message : String(error))); }
  };
  const exportMarkdown = () => {
    const rows = conversationMessages();
    const body = rows.map((m) => [
      String(m.user ?? '').trim() ? '**You**\n\n' + String(m.user).trim() : '',
      String(m.assistant ?? '').trim() ? '**Ramo**\n\n' + String(m.assistant).trim() : '',
    ].filter((part) => part.trim()).join('\n\n')).filter((part) => part.trim()).join('\n\n---\n\n');
    if (!body.trim()) { showToast('Nothing to export yet.'); return; }
    const blob = new Blob([body], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'ramo-conversation.md';
    a.click();
    URL.revokeObjectURL(url);
    showToast('Saved ramo-conversation.md.');
  };
  const SECTIONS = [
    { id: 'setup', label: 'Setup' },
    { id: 'general', label: 'General' },
    { id: 'memory', label: 'Memory' },
    { id: 'models', label: 'Models' },
    { id: 'voice', label: 'Voice' },
    { id: 'tools', label: 'Tools' },
    { id: 'session', label: 'Session' },
    { id: 'discord', label: 'Discord' },
    { id: 'connections', label: 'Connections' },
    { id: 'hardware', label: 'Hardware' },
    { id: 'about', label: 'About' },
  ] as const;
  const SECTION_ICONS: Record<string, string> = {
    general: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M4 12h16M4 17h16"/><circle cx="9" cy="7" r="2.2" fill="var(--oc-paper,#282b2d)"/><circle cx="15" cy="12" r="2.2" fill="var(--oc-paper,#282b2d)"/><circle cx="7" cy="17" r="2.2" fill="var(--oc-paper,#282b2d)"/></svg>',
    memory: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3M15 3v3M3 9h3M3 15h3M18 9h3M18 15h3M9 18v3M15 18v3"/></svg>',
    session: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h7v7H4z"/><path d="M13 6h7v7h-7z" stroke-dasharray="2.4 2.4"/><path d="M4 15h7v4H4z"/><path d="M13 15h7v4h-7z" stroke-dasharray="2.4 2.4"/></svg>',
    discord: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/><circle cx="9" cy="10.5" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="10.5" r="1.1" fill="currentColor" stroke="none"/></svg>',
    connections: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a5 5 0 0 0 7.1 0l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7.1 0l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7"/></svg>',
    models: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="4" y="4" width="16" height="6.5" rx="2"/><rect x="4" y="13.5" width="16" height="6.5" rx="2"/></svg>',
    voice: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.8 11.4v.6a6.2 6.2 0 0 0 12.4 0v-.6M12 18.4V21M9 21h6"/></svg>',
    tools: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.7 2.7-2.3-2.3z"/></svg>',
    hardware: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M2 9h4M2 15h4M18 9h4M18 15h4M9 22v-4M15 22v-4"/></svg>',
    about: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 8h.01"/></svg>',
  };
  const pickSection = (id: string) => {
    setSection(id);
    try { localStorage.setItem('ramo-settings-section-v1', id); } catch { /* memory-only */ }
  };
  return (
    <Shell title="Settings">
      <div className="oc-settings-layout">
        <nav className="oc-settings-nav" aria-label="Settings sections">
          {SECTIONS.map((item) => (
            <button key={item.id} type="button" className="oc-settings-tab" aria-current={section === item.id ? 'page' : undefined} onClick={() => pickSection(item.id)}>
              <span className="oc-settings-tab-icon" dangerouslySetInnerHTML={{ __html: SECTION_ICONS[item.id] }} />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <section className="oc-settings-panel" aria-label="Settings panel">
          {section === 'setup' ? <SetupScreen embedded /> : null}
          {section === 'general' ? (
            <div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Theme</span>
                <span className="oc-settings-row-control">
                  <span className="oc-settings-row-value">{theme === 'paper' ? 'Paper' : 'Graphite'}</span>
                  <button type="button" role="switch" aria-checked={theme === 'paper'} aria-label="Toggle theme" className="oc-toggle" onClick={toggleTheme}>
                    <span className="oc-toggle-knob" aria-hidden="true" />
                  </button>
                </span>
              </div>
            </div>
          ) : null}
          {section === 'memory' ? (
            <div className="oc-memory-mount"><MemoryIsland /></div>
          ) : null}
          {section === 'models' ? (
            <div>
              <label className="oc-page-field">Assistant model
                <select className="oc-chat-model-select" disabled={checkingModels || !modelChoices.length} value={modelChoices.find(choice=>matchesModelChoice(choice,assistantModel))?.name || ''} onChange={modelSet('Assistant Model')} aria-label="Assistant model">
                  {!modelChoices.some(choice=>matchesModelChoice(choice,assistantModel)) && <option value="" disabled>{assistantModel ? `Unavailable: ${assistantModel}` : 'Choose a model'}</option>}
                  {modelChoices.map((choice) => <option key={choice.name} value={choice.name}>{choice.label === choice.name ? choice.label : choice.label + ' · ' + choice.name}</option>)}
                </select>
              </label>
              <div className="oc-page-row">
                <button type="button" className="oc-shell-button" disabled={checkingModels} onClick={() => void checkOllama()}>{checkingModels ? 'Checking…' : 'Refresh models'}</button>
                <span className="oc-page-note-inline" role="status">{ollama}</span>
                <button type="button" className="oc-shell-button-quiet" onClick={() => pickSection('setup')}>Open Setup</button>
              </div>
              <details><summary>Advanced model settings</summary><div className="oc-page-row">
                <button type="button" className="oc-shell-button-quiet" onClick={() => window.ramoDesktop.openModelManager()}>Local Model Manager</button>
                <button type="button" className="oc-shell-button-quiet" onClick={() => void unloadAllModels()}>Unload all models</button>
              </div></details>
            </div>
          ) : null}
          {section === 'voice' ? (
            <div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Read replies aloud</span>
                <span className="oc-settings-row-control">
                  <span className="oc-settings-row-value">{!voice ? '—' : voiceBusy ? 'Working…' : voice.enabled ? (voice.installing ? 'Installing…' : 'On') : 'Off'}</span>
                  <button type="button" role="switch" aria-checked={!!voice?.enabled} aria-label="Read replies aloud" aria-describedby="ramo-voice-help" className="oc-toggle" disabled={voiceBusy || !voice} onClick={() => setVoiceEnabled(!voice?.enabled)}>
                    <span className="oc-toggle-knob" aria-hidden="true" />
                  </button>
                </span>
              </div>
              <p id="ramo-voice-help" className="oc-page-note">Read new chat replies aloud. The first use may download a voice for this computer. This doesn’t turn on the microphone; use the mic in chat to dictate.</p>
              {voice?.enabled ? (
                <label className="oc-page-field">Speaker voice
                  <select value={voice.voice} aria-label="Speaker voice" onChange={(event) => setVoiceName(event.target.value)}>
                    <option value="michael">Michael</option>
                    <option value="george">George</option>
                    <option value="alba">Alba</option>
                    <option value="lola">Lola</option>
                  </select>
                </label>
              ) : null}
            </div>
          ) : null}
          {section === 'tools' ? (
            <div>
              <label className="oc-page-field">Tool access
                <select aria-label="Tool access" aria-describedby="ramo-tools-help" value={toolAccessValue} onChange={(event) => setToolAccess(event.target.value)}>
                  <option value="ask">Ask first (recommended)</option>
                  <option value="read">Read only</option>
                  <option value="full">Full access</option>
                </select>
              </label>
              <p id="ramo-tools-help" className="oc-page-note">This is the default for new chats. Ask first lets Ramo read but asks before tools change files or run commands. Read only blocks those actions. Full access skips those approval prompts. Chats with their own tool setting keep it.</p>
            </div>
          ) : null}
          {section === 'session' ? (
            <div>
              {pickedChat&&<label className="oc-page-field"><input type="checkbox" checked={!!(pickedChat as any).memoryIsolation} onChange={async e=>{
                const chat=pickedChat as any;
                try{
                  const memoryIsolation=e.target.checked;
                  const result=await (window as any).ramoDesktop.work.request('memoryScope',{chatId:chat.id,expectedRevision:chat.revision||0,memoryIsolation});
                  chat.memoryIsolation=memoryIsolation;chat.revision=result.chat.revision;assistantApi()?.engine?.store?.save?.();redraw(i=>i+1);
                }catch(err){showToast(String(err))}
              }}/> Isolate {pickedChat.title||'Main'} from personal memory</label>}
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Model</span>
                <span className="oc-settings-row-control"><span className="oc-settings-row-value">{(pickedChat as any)?.modelId||currentModel} · {pickedChat?.pi?.cwd||"Assistant"}</span></span>
              </div>
              <label className="oc-page-field">Conversation to act on
                <select value={pickedChat?.id || ''} aria-label="Conversation to act on" onChange={(event) => pickChat(event.target.value)}>
                  {chatList.length === 0 ? <option value="">No chats yet</option> : chatList.map((c) => <option key={c.id} value={c.id}>{chatLabel(c)}</option>)}
                </select>
              </label>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Acting on</span>
                <span className="oc-settings-row-control"><span className="oc-settings-row-value" title={pickedChat ? chatLabel(pickedChat) : ''}>{pickedChat ? chatLabel(pickedChat) : chatTitle}</span></span>
              </div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Activity</span>
                <span className="oc-settings-row-control"><span className="oc-settings-row-value">{busy ? 'Working' : 'Idle'}</span></span>
              </div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label" title="How much information this model can consider at once. Tokens are pieces of text.">Context (model’s working space)</span>
                <span className="oc-settings-row-control"><span className="oc-settings-row-value">{contextInfo.percent}% · {contextInfo.used.toLocaleString()} / {contextInfo.ctxWindow.toLocaleString()} tokens</span></span>
              </div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Branch</span>
                <span className="oc-settings-row-control">
                  <button type="button" className="oc-shell-button" onClick={() => void branchNow()}>Branch this conversation</button>
                </span>
              </div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Rewind</span>
                <span className="oc-settings-row-control">
                  <button type="button" className="oc-shell-button" disabled={busy || undoPoints.length === 0} title={busy ? 'Stop the active task before rewinding' : undefined} onClick={() => void rewind()}>Undo last file changes</button>
                  {undoPoints.slice(0, 5).map((point) => (
                    <button key={point.id} type="button" className="oc-shell-button-quiet" title={`${point.files.join(', ')} — ${new Date(point.at).toLocaleString()}`} onClick={() => void rewind(point.id)}>
                      {point.label.length > 40 ? point.label.slice(0, 40) + '…' : point.label}
                    </button>
                  ))}
                </span>
              </div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Compact</span>
                <span className="oc-settings-row-control">
                  <button type="button" className="oc-shell-button" disabled={busy} title={busy ? 'Stop the active task before compacting' : undefined} onClick={() => void compactNow()}>Compact context now</button>
                </span>
              </div>
              <div className="oc-settings-row">
                <span className="oc-settings-row-label">Export</span>
                <span className="oc-settings-row-control">
                  <button type="button" className="oc-shell-button-quiet" onClick={() => void exportSession()}>Session (.json)</button>
                  <button type="button" className="oc-shell-button-quiet" onClick={exportMarkdown}>Markdown (.md)</button>
                </span>
              </div>
            </div>
          ) : null}
          {section === 'discord' ? <ConnectionsSettings only="discord" /> : null}
          {section === 'connections' ? (
            <ConnectionsSettings />
          ) : null}
          {section === 'hardware' ? (
            <div>
              <section className="oc-hw-section" aria-label="Operating System">
                <h3 className="oc-hw-heading">Operating System</h3>
                <div className="oc-hw-card">
                  <div className="oc-hw-row"><span className="oc-hw-key">Name</span><span className="oc-hw-val">{osName}</span></div>
                  <div className="oc-hw-row"><span className="oc-hw-key">Version</span><span className="oc-hw-val">{osVersion}</span></div>
                </div>
              </section>
              <section className="oc-hw-section" aria-label="CPU">
                <h3 className="oc-hw-heading">CPU</h3>
                <div className="oc-hw-card">
                  <div className="oc-hw-row"><span className="oc-hw-key">Model</span><span className="oc-hw-val">{hw?.cpu?.name ?? '—'}</span></div>
                  <div className="oc-hw-row"><span className="oc-hw-key">Architecture</span><span className="oc-hw-val">{arch}</span></div>
                  <div className="oc-hw-row"><span className="oc-hw-key">Cores</span><span className="oc-hw-val">{hw?.cpu?.logicalCores ?? '—'}</span></div>
                  <div className="oc-hw-row"><span className="oc-hw-key">Usage</span>
                    <span className="oc-hw-usage">
                      <span className="oc-hw-bar"><span className="oc-hw-bar-fill" style={{ width: String(pct(hw?.cpu?.percent) ?? 0) + '%' }} /></span>
                      <span className="oc-hw-usage-pct">{hwBusy && !hw ? '…' : pct(hw?.cpu?.percent) === null ? '—' : pct(hw?.cpu?.percent) + '%'}</span>
                    </span>
                  </div>
                </div>
              </section>
              <section className="oc-hw-section" aria-label="Memory">
                <h3 className="oc-hw-heading">Memory</h3>
                <div className="oc-hw-card">
                  <div className="oc-hw-row"><span className="oc-hw-key">Total RAM</span><span className="oc-hw-val">{gb(bytesToGb(hw?.ram?.totalBytes))}</span></div>
                  <div className="oc-hw-row"><span className="oc-hw-key">Available RAM</span><span className="oc-hw-val">{gb(bytesToGb(hw?.ram?.availableBytes))}</span></div>
                  <div className="oc-hw-row"><span className="oc-hw-key">Usage</span>
                    <span className="oc-hw-usage">
                      <span className="oc-hw-bar"><span className="oc-hw-bar-fill" style={{ width: String(pct(hw?.ram?.percent) ?? 0) + '%' }} /></span>
                      <span className="oc-hw-usage-pct">{pct(hw?.ram?.percent) === null ? '—' : pct(hw?.ram?.percent) + '%'}</span>
                    </span>
                  </div>
                </div>
              </section>
              <section className="oc-hw-section" aria-label="GPUs">
                <h3 className="oc-hw-heading oc-hw-heading-row"><span>GPUs</span><button type="button" className="oc-hw-refresh" onClick={() => void loadHw()} disabled={hwBusy} aria-label="Refresh hardware readings">↻ Refresh</button></h3>
                {orderedGpus.length === 0 && hwBusy ? <p className="oc-page-note">Reading hardware…</p> : null}
                {orderedGpus.map((gpu) => {
                  const usedTotal = typeof gpu.vramTotalMiB === 'number' && gpu.vramTotalMiB > 0;
                  const freeGiB = usedTotal && typeof gpu.vramUsedMiB === 'number' ? (gpu.vramTotalMiB! - gpu.vramUsedMiB!) / 1024 : null;
                  const totalGiB = usedTotal ? gpu.vramTotalMiB! / 1024 : null;
                  const vramPct = typeof gpu.vramPercent === 'number' ? Math.min(100, Math.max(0, gpu.vramPercent)) : 0;
                  return (
                    <article key={gpu.id} className="oc-hw-gpu-card" aria-label={'GPU ' + gpu.name}>
                      <header className="oc-hw-gpu-head">
                        <span className="oc-hw-gpu-name">{gpu.name}</span>
                        {gpu.source === 'NVIDIA driver' ? <span className="oc-hw-badge cuda">CUDA</span> : null}
                      </header>
                      {usedTotal ? <>
                        <div className="oc-hw-vram-label"><span>VRAM</span><span>{freeGiB!.toFixed(2) + ' GB free of ' + totalGiB!.toFixed(2) + ' GB'}</span></div>
                        <div className="oc-hw-bar vram" aria-hidden="true"><span className="oc-hw-bar-fill" style={{ width: String(vramPct) + '%' }} /></div>
                      </> : null}
                      <dl className="oc-hw-gpu-meta">
                        {gpu.driverVersion ? <div><dt>Driver Version</dt><dd>{gpu.driverVersion}</dd></div> : null}
                        {gpu.computeCapability ? <div><dt>Compute Capability</dt><dd>{gpu.computeCapability}</dd></div> : null}
                        {typeof gpu.percent === 'number' ? <div><dt>Usage</dt><dd>{gpu.percent.toFixed(0)}%</dd></div> : null}
                        {typeof gpu.temperatureC === 'number' ? <div><dt>Temperature</dt><dd>{gpu.temperatureC}°C</dd></div> : null}
                      </dl>
                      {gpu.available === false ? <p className="oc-page-note-inline">No engine readings available</p> : null}
                    </article>
                  );
                })}
              </section>
            </div>
          ) : null}
          {section === 'about' ? (
            <div>
              <div className="oc-about-identity">
                <div className="oc-about-core" aria-hidden="true">
                  <AsterSvg vars={ASTER_IDLE_VARS} />
                </div>
                <span className="oc-about-name">Ramo</span>
              </div>
              <div className="oc-hw-card">
                <div className="oc-hw-row"><span className="oc-hw-key">Ramo Unified</span><span className="oc-hw-val">v3.0.0-dev</span></div>
                <div className="oc-hw-row"><span className="oc-hw-key">Electron</span><span className="oc-hw-val">{electronLine}</span></div>
                <div className="oc-hw-row"><span className="oc-hw-key">React</span><span className="oc-hw-val">19</span></div>
                <div className="oc-hw-row"><span className="oc-hw-key">Engine</span><span className="oc-hw-val">Ramo-owned kernel</span></div>
              </div>
              <AboutDataFolder />
            </div>
          ) : null}
        </section>
      </div>
    </Shell>
  );
}

interface SystemGpuReading {
  id: string;
  index: number;
  name: string;
  percent: number | null;
  vramUsedMiB: number | null;
  vramTotalMiB: number | null;
  vramPercent: number | null;
  temperatureC: number | null;
  source?: string;
  driverVersion?: string | null;
  computeCapability?: string | null;
  available?: boolean;
}
interface SystemSnapshot {
  timestamp: number;
  cpu: { name: string; logicalCores: number | null; percent: number | null };
  ram: { totalBytes: number; usedBytes: number; availableBytes: number; percent: number | null };
  gpus: SystemGpuReading[];
  os?: { platform: string; arch: string; release: string; version: string; node: string };
}
