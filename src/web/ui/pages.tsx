import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useGpuReading } from '../../ui/lib/gpu-reading';
import type { CoreStatus } from '../../ui/agent-client';
import { useRamoDialog } from '../../ui/dialogs/RamoDialog';
import { renderMarkdown } from '../../ui/lib/markdown';

export const requestJson = async (url: string, body?: unknown) => {
  const response = await fetch(url, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Ramo could not complete that request.');
  return data;
};
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const textOf = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content) ? content.map((block) => typeof block?.text === 'string' ? block.text : '').join(' ') : '';

type MemoryProjection = {
  generatedAt: string; tier: string; budget: number;
  status: { facts: number; notes: number; lastDreamAt: string | null; estimatedTokens: number; injectedTokens: number };
  hot: { text: string; tokens: number; sections: { name: string; body: string }[] };
  notes: { path: string; name: string; description: string; groups: { heading: string; facts: string[] }[] }[];
  daily: { path: string; date: string; entries: { time: string; text: string }[] }[];
  timeline: { id: string; text: string; recordedLabel: string; status: string }[];
  dreams: { id: string; startedAt: string; model: string; status: string; created: number; retracted: number; merged: number }[];
  search: null | { query: string; facts: { id: string; text: string; rank: number; superseded: boolean }[] };
  command: null | { id: string; action: string; ok: boolean; reason: string };
};

export function MemoryPage() {
  const { editText } = useRamoDialog();
  const [data, setData] = useState<MemoryProjection | null>(null);
  const [reason, setReason] = useState('');
  const [tab, setTab] = useState<'memory' | 'timeline' | 'notes' | 'daily' | 'dreams'>('memory');
  const [query, setQuery] = useState('');
  const [fact, setFact] = useState('');
  const [editHot, setEditHot] = useState(false);
  const [hotText, setHotText] = useState('');
  const [busy, setBusy] = useState(false);
  const editHotRef = useRef(false);
  useEffect(() => { editHotRef.current = editHot; }, [editHot]);
  const load = useCallback(async () => {
    try { const result = await requestJson('/api/memory'); setData(result.projection); setReason(result.reason || ''); if (result.projection && !editHotRef.current) setHotText(result.projection.hot.text); }
    catch (error) { setReason(message(error)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const onChanged = () => { void load(); }; window.addEventListener('ramo-memory-changed', onChanged); return () => window.removeEventListener('ramo-memory-changed', onChanged); }, [load]);
  const command = async (body: Record<string, unknown>) => {
    setBusy(true);
    try { const result = await requestJson('/api/memory', body); setReason(result.reason || ''); await load(); }
    catch (error) { setReason(message(error)); }
    finally { setBusy(false); }
  };
  return <main className="web-settings web-memory">
    <section><div className="web-settings-kicker">LOCAL MEMORY</div><h1>What Ramo remembers</h1>
      {data && <p>{data.status.facts} current lines · {data.status.notes} topic notes · {data.status.injectedTokens}/{data.budget} tokens injected · {data.tier} tier</p>}
      <div className="web-inline-actions"><button disabled={busy} onClick={() => void load()}>Refresh</button><button disabled={busy} onClick={() => void command({ action: 'dream' })}>Consolidate now</button></div>
      {reason && <p className="web-inline-notice" role="status">{reason}</p>}
      <form className="web-memory-search" onSubmit={(event) => { event.preventDefault(); if (query.trim()) void command({ action: 'search', query }); }}><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search memory" aria-label="Search memory" /><button disabled={busy}>Search</button></form>
      <form className="web-memory-add" onSubmit={(event) => { event.preventDefault(); if (fact.trim()) void command({ action: 'add-fact', text: fact }).then(() => { setFact(''); setTab('daily'); }); }}><input value={fact} onChange={(event) => setFact(event.target.value)} placeholder="Add a fact to today's notes" aria-label="New memory fact" /><button disabled={busy}>Add</button></form>
    </section>
    {data?.search && <section><h2>Search: {data.search.query}</h2>{data.search.facts.length ? data.search.facts.map((row) => <div className="web-memory-row" key={row.id}><p>{row.text}</p><button onClick={() => void command({ action: 'forget-fact', text: row.text })}>Forget</button></div>) : <p>No matching facts.</p>}</section>}
    <nav className="web-tabs" aria-label="Memory views">{(['memory', 'timeline', 'notes', 'daily', 'dreams'] as const).map((name) => <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name[0].toUpperCase() + name.slice(1)}</button>)}</nav>
    {!data ? <p className="web-empty-note">No memory projection is available yet.</p> : <>
      {tab === 'memory' && <section><div className="web-inline-actions"><button onClick={() => setEditHot((value) => !value)}>{editHot ? 'Cancel editing' : 'Edit MEMORY.md'}</button></div>
        {editHot ? <><textarea className="web-hot-editor" value={hotText} onChange={(event) => setHotText(event.target.value)} aria-label="Edit MEMORY.md" /><button disabled={busy} onClick={() => void command({ action: 'write-hot', content: hotText }).then(() => setEditHot(false))}>Save MEMORY.md</button></>
          : data.hot.sections.map((section) => <article className="web-memory-section" key={section.name}><h2>{section.name}</h2>{section.body.split(/\r?\n/).filter((line) => line.trim()).map((line, index) => <div className="web-memory-row" key={index}><p>{line}</p>{line.trim().startsWith('-') && <span><button onClick={async () => {const replacement = await editText({ title: 'Edit memory', initialValue: line.replace(/^\s*-\s*/, ''), inputLabel: 'Memory line', accept: 'Save edit' }); if (replacement) void command({ action: 'edit-fact', text: line, replace: replacement }); }}>Edit</button><button onClick={() => void command({ action: 'forget-fact', text: line })}>Forget</button></span>}</div>)}</article>)}
      </section>}
      {tab === 'timeline' && <section>{data.timeline.length ? data.timeline.map((row) => <div className="web-memory-row" key={row.id}><p>{row.text}</p><small>{row.status}</small><button onClick={() => void command({ action: 'forget-fact', text: row.text })}>Forget</button></div>) : <p>No current memory lines.</p>}</section>}
      {tab === 'notes' && <section>{data.notes.length ? data.notes.map((note) => <article className="web-memory-section" key={note.path}><h2>{note.name}</h2><p>{note.description}</p>{note.groups.map((group, index) => <div key={index}><h3>{group.heading}</h3>{group.facts.filter((line) => !/^\|?[\s:|-]+\|?$/.test(line)).map((line) => <p key={line}>{line}</p>)}</div>)}</article>) : <p>No topic notes yet.</p>}</section>}
      {tab === 'daily' && <section>{data.daily.length ? data.daily.map((day) => <article className="web-memory-section" key={day.path}><h2>{day.date}</h2>{day.entries.map((entry, index) => <p key={index}>{entry.text}</p>)}</article>) : <p>No daily notes yet.</p>}</section>}
      {tab === 'dreams' && <section>{data.dreams.length ? data.dreams.map((dream) => <article className="web-memory-section" key={dream.id}><h2>{dream.id}</h2><p>{dream.status} · {dream.model}<br />{dream.created} added · {dream.merged} changed · {dream.retracted} removed<br />{dream.startedAt}</p><button disabled={busy} onClick={() => void command({ action: 'revert-dream', dreamId: dream.id })}>Revert this consolidation</button></article>) : <p>No consolidations yet.</p>}</section>}
    </>}
  </main>;
}

export function ResearchPage({ chats,onStart }: { chats:{id:string;title:string}[]; onStart: (topic: string,id:string) => void }) {
  const [target,setTarget]=useState('');
  const [topic, setTopic] = useState('');
  const [readError,readFailed]=useState('');
  const [reports, setReports] = useState<any[]>([]);
  useEffect(() => { void requestJson('/api/research').then(setReports).catch(e=>readFailed(message(e))); }, []);
  return <main className="web-settings"><section><div className="web-settings-kicker">DEEP RESEARCH</div><h1>Research</h1><label>Research in <select value={target} onChange={e=>setTarget(e.target.value)}><option value="">Choose a conversation</option>{chats.map(chat=><option key={chat.id} value={chat.id}>{chat.title}</option>)}</select></label><p>Investigate with real web sources and save a grounded report on this PC.</p><form className="web-memory-add" onSubmit={(event) => { event.preventDefault(); if (topic.trim() && target) { onStart(topic.trim(),target); setTopic(''); } }}><input value={topic} onChange={(event) => setTopic(event.target.value)} placeholder="Research a topic…" aria-label="Research topic" /><button disabled={!topic.trim() || !target}>Start research</button></form></section>
    <section><h2>Saved research</h2>{readError?<p role='alert'>{readError}</p>:reports.length ? reports.map((report) => <details className="web-memory-section" key={report.id}><summary>{report.title}</summary><p>{report.checked_at} · {report.status} · {report.sources?.length || 0} sources</p><div className="web-message-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(String(report.content || '')) }} />{!!report.sources?.length && <ul>{report.sources.map((url: string) => <li key={url}><a href={url} target="_blank" rel="noreferrer">{url}</a></li>)}</ul>}</details>) : <p>No saved research yet.</p>}</section></main>;
}

type TreeRow = { id: string; type: string; customType?: string; label?: string; summary?: string; message?: { role?: string; content?: unknown }; depth: number };
export function SessionsPage({ chatId,label,onState, onChat, onError }: { chatId:string;label:string; onState: (data: any) => void; onChat: (chat: any) => void; onError: (text: string) => void }) {
  const { confirmAction } = useRamoDialog();
  const query="?chatId="+encodeURIComponent(chatId);
  const [rows, setRows] = useState<TreeRow[]>([]);
  const [undoPoints, setUndoPoints] = useState<{ id: string; label: string; at: number; files: string[] }[]>([]);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => { setLoading(true); try { setRows(await requestJson('/api/tree'+query)); } catch (error) { onError(message(error)); } finally { setLoading(false); } try { const data = await requestJson('/api/undo'+query); setUndoPoints(Array.isArray(data.undoPoints) ? data.undoPoints : []); } catch { setUndoPoints([]); } }, [onError]);
  const rewind = async (entryId: string) => { if (!await confirmAction({ title: 'Restore files and rewind?', description: 'Later messages will stay in the session tree.', accept: 'Restore and rewind', danger: true })) return; try { const result = await requestJson('/api/undo'+query, { entryId }); onState(result); await load(); } catch (error) { onError(message(error)); } };
  useEffect(() => { void load(); }, [load]);
  const act = async (url: string, body: Record<string, unknown> = {}) => { try { const result = await requestJson(url+query, body); onState(result); if (result.chat) onChat(result.chat); await load(); } catch (error) { onError(message(error)); } };
  const importFile = async (file?: File) => { if (!file) return; try { const result = await requestJson('/api/import', { text: await file.text(), title: file.name.replace(/\.(?:jsonl|ndjson)$/i, '') }); onState(result); onChat(result.chat); } catch (error) { onError(message(error)); } };
  return <main className="web-session-controls"><section><p>{label}</p><div className="web-settings-kicker">SESSION</div><h1>Conversation controls</h1><p>Navigate the saved turn tree, branch without losing the original, compact context, or start with fresh context while keeping the saved session.</p>
    <div className="web-inline-actions"><button disabled={loading} onClick={() => void load()}>Refresh tree</button><button onClick={() => void act('/api/compact')}>Compact context</button><button onClick={() => void act('/api/context/clear')}>Clear context</button></div>
    <div className="web-inline-actions"><a className="web-action-link" href={"/api/export"+query} download>Export NDJSON</a><a className="web-action-link" href={"/api/export/markdown"+query} download>Export Markdown</a><label className="web-action-link">Import session<input hidden type="file" accept=".jsonl,.ndjson" onChange={(event) => void importFile(event.target.files?.[0])} /></label></div>
  </section><section><h2>Undo file changes</h2>{undoPoints.length ? undoPoints.slice(0, 5).map((point) => <div className="web-tree-row" key={point.id}><span>undo</span><p title={(point.files || []).join(', ')}>{point.label} · {new Date(point.at).toLocaleString()}</p><button onClick={() => void rewind(point.id)}>Restore</button></div>) : <p>No undo points in this conversation yet. File-writing turns record one automatically.</p>}</section><section><h2>Turn timeline</h2>{loading ? <p>Loading timeline…</p> : rows.length ? rows.map((row) => {
    const title = row.label || (row.type === 'message' ? `${row.message?.role || 'message'}: ${textOf(row.message?.content).replace(/\s+/g, ' ').trim().slice(0, 100)}` : row.type === 'compaction' ? `Compaction: ${String(row.summary || '').slice(0, 100)}` : row.customType || row.type);
    return <div className="web-tree-row" style={{ paddingLeft: Math.min(row.depth, 6) * 14 }} key={row.id}><span>{row.type}</span><p title={title}>{title || '(empty)'}</p><button onClick={() => void act('/api/tree/navigate', { entryId: row.id })}>Go</button><button onClick={() => void act('/api/fork', { entryId: row.id })}>Branch</button></div>;
  }) : <p>No turns recorded yet.</p>}</section></main>;
}

export function TextWorkspace() {
  const [documents, setDocuments] = useState<{ id: string; name: string; content: string }[]>(() => { try { return JSON.parse(localStorage.getItem('ramo-web-documents') || '[]'); } catch { return []; } });
  const [name, setName] = useState(''); const [content, setContent] = useState('');
  const save = () => { const next = [...documents, { id: `doc-${Date.now()}`, name: name.trim() || 'untitled.txt', content }]; setDocuments(next); localStorage.setItem('ramo-web-documents', JSON.stringify(next)); setName(''); setContent(''); };
  const download = (doc: { name: string; content: string }) => { const url = URL.createObjectURL(new Blob([doc.content], { type: 'text/plain' })); const link = window.document.createElement('a'); link.href = url; link.download = doc.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
  return <section><div className="web-settings-kicker">TEXT WORKSPACE</div><h2>Notes & documents</h2><label className="web-field">Open text file<input type="file" accept=".txt,.md,text/plain" onChange={(event) => { const file = event.target.files?.[0]; if (file) void file.text().then((text) => { setName(file.name); setContent(text); }); }} /></label><label className="web-field">File name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="untitled.txt" /></label><textarea className="web-hot-editor" value={content} onChange={(event) => setContent(event.target.value)} placeholder="Paste or write text…" /><div className="web-inline-actions"><button onClick={save}>Save in this browser</button><button disabled={!content} onClick={() => download({ name: name || 'untitled.txt', content })}>Download .txt</button></div>{documents.map((doc) => <button key={doc.id} onClick={() => { setName(doc.name); setContent(doc.content); }}>{doc.name}</button>)}</section>;
}

export function SystemSettings() {
  const [system, setSystem] = useState<any>(null);
  const [sample, setSample] = useState<(CoreStatus['gpu'] & { observedAt?: number })>();
  const { gpu, stale } = useGpuReading(sample, sample?.observedAt);
  const [unloading, setUnloading] = useState(false);
  const [unloadNote, setUnloadNote] = useState('');
  useEffect(() => {
    void requestJson('/api/system').then(setSystem).catch(() => setSystem(null));
    let mounted = true;
    let timer: number;
    const poll = async () => {
      if (!document.hidden) {
        const result = await requestJson('/api/gpu').catch(() => ({available:false}));
        if (mounted) setSample(result);
      }
      if (mounted) timer = window.setTimeout(poll, 5000);
    };
    void poll();
    return () => { mounted = false; window.clearTimeout(timer); };
  }, []);
  const unloadAll = async () => {
    setUnloading(true); setUnloadNote('');
    try {
      const result = await requestJson('/api/vram/unload-all', {});
      const cleared = result?.cleared || [];
      setUnloadNote(cleared.length ? `Unloaded: ${cleared.map((item: any) => item.id).join(', ')}. VRAM stays free until the next chat reloads a model.` : 'No model was loaded — VRAM already free.');
    } catch (error) { setUnloadNote(message(error)); }
    finally { setUnloading(false); }
  };
  return <section><div className="web-settings-kicker">SYSTEM</div><h2>PC status</h2>{system ? <p>{system.platform} {system.release} · {system.arch}<br />{system.cpu}<br />{(system.freeMemory / 1073741824).toFixed(1)} GB free of {(system.totalMemory / 1073741824).toFixed(1)} GB RAM<br />Tailscale {system.tailscale}</p> : <p>Reading local PC status…</p>}
    <h3>Graphics card</h3>
    {!gpu && <p>{sample?.name && <>{sample.name}<br /></>}{stale ? 'GPU sample expired' : sample ? 'GPU readings unavailable' : 'Checking GPU…'}</p>}
    {gpu?.available && <p>{gpu.name}<br />{gpu.utilization != null ? gpu.utilization + '% in use' : 'GPU load unavailable'} · {gpu.memoryUsed != null && gpu.memoryTotal != null ? (gpu.memoryUsed / 1024).toFixed(1) + ' of ' + (gpu.memoryTotal / 1024).toFixed(1) + ' GB VRAM (all apps)' : 'VRAM unavailable'} · {gpu.temperature != null ? gpu.temperature + ' °C' : 'Temperature unavailable'}</p>}
    <p>Unload models to free graphics memory.</p>
    <div className="web-inline-actions"><button disabled={unloading} onClick={() => void unloadAll()}>{unloading ? 'Unloading…' : 'Unload all models'}</button></div>
    {unloadNote && <p className="web-inline-notice" role="status">{unloadNote}</p>}
  </section>;
}

export function DiscordSettings() {
  const [status, setStatus] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const load = useCallback(async () => { try { setStatus(await requestJson('/api/discord')); } catch(e){setStatus(null);setNote(message(e))} }, []);
  useEffect(() => {
    void load();
    const refresh = () => { setNote(''); void load(); };
    window.addEventListener('ramo-discord-saved', refresh);
    return () => window.removeEventListener('ramo-discord-saved', refresh);
  }, [load]);
  const toggle = async (start: boolean) => {
    setBusy(true); setNote('');
    try {
      const result = await requestJson(start ? '/api/discord/start' : '/api/discord/stop', {});
      setStatus(result);
      setNote(start && !result.running ? 'Discord did not start. Check the token and allowed users.'
        : result.running ? 'Discord bot started.' : 'Discord bot stopped.');
    } catch (error) { setNote(message(error)); await load(); }
    finally { setBusy(false); }
  };
  return <section><div className="web-settings-kicker">DISCORD</div><h2>Discord bot</h2>
    {status ? <>
      <p>{status.configured
        ? (status.connected ? 'Connected — Ramo answers here and scheduled reports/reminders are delivered to Discord.' : 'Configured but not connected.')
        : 'No Discord token saved yet — add it under Connections below, then start the bot here.'}</p>
      <p>Ramo remembers Start and Stop across restarts. Changing the token or Application ID turns the bot off.</p>
      <div className="web-inline-actions">
        {(status.running || status.starting || status.enabled) && <button disabled={busy} onClick={() => void toggle(false)}>{busy ? 'Working…' : 'Stop Discord bot'}</button>}
        {!status.running && !status.starting && <button disabled={busy || !status.configured || !status.allowlistCount} onClick={() => void toggle(true)}>{busy ? 'Working…' : 'Start Discord bot'}</button>}
      </div>
    </> : !note&&<p>Reading Discord status…</p>}
    {note && <p className="web-inline-notice" role="status">{note}</p>}
  </section>;
}

/**
 * Settings → Connections on the phone web client (parity with the desktop
 * page): the same Discord / Email / Phone fields, tests and guides, backed
 * by the gateway's /api/integrations routes. Secrets are write-only here.
 */
export function ConnectionsSettings() {
  const [status, setStatus] = useState<any>(null);
  const [tailscale, setTailscale] = useState<any>(null);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [dToken, setDToken] = useState('');
  const [dAppId, setDAppId] = useState('');
  const [dAllowlist, setDAllowlist] = useState('');
  const [eAccount, setEAccount] = useState('');
  const [ePassword, setEPassword] = useState('');
  const [imapHost, setImapHost] = useState('imap.gmail.com');
  const [imapPort, setImapPort] = useState('993');
  const [imapSecure, setImapSecure] = useState(true);
  const [smtpHost, setSmtpHost] = useState('smtp.gmail.com');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpSecure, setSmtpSecure] = useState(false);
  const [phonePort, setPhonePort] = useState('8787');
  const [phoneToken, setPhoneToken] = useState('');
  const apply = useCallback((next: any) => {
    setStatus(next);
    setDAppId(next?.discord?.appId || '');
    setDAllowlist((next?.discord?.allowlist || []).join('\n'));
    setEAccount(next?.email?.account || '');
    if (next?.email?.imap) { setImapHost(next.email.imap.host); setImapPort(String(next.email.imap.port)); setImapSecure(!!next.email.imap.secure); }
    if (next?.email?.smtp) { setSmtpHost(next.email.smtp.host); setSmtpPort(String(next.email.smtp.port)); setSmtpSecure(!!next.email.smtp.secure); }
    setPhonePort(String(next?.webPhone?.port || 8787));
  }, []);
  const load = useCallback(async () => {
    try { apply(await requestJson('/api/integrations')); } catch (error) { setNote(message(error)); }
    try { setTailscale(await requestJson('/api/integrations/tailscale')); } catch { setTailscale(null); }
  }, [apply]);
  useEffect(() => { void load(); }, [load]);
  const act = async (key: string, fn: () => Promise<string>) => {
    setBusy(key); setNote('');
    try { setNote(await fn()); } catch (error) { setNote(message(error)); }
    finally { setBusy(''); }
  };
  const save = (kind: string) => act(kind, async () => {
    const patch: any = {};
    if (kind === 'discord') { patch.discord = { appId: dAppId, allowlist: dAllowlist.split(/[\n,;]+/).map((v: string) => v.trim()).filter(Boolean), ...(dToken.trim() ? { token: dToken.trim() } : {}) }; }
    if (kind === 'email') { patch.email = { account: eAccount, imap: { host: imapHost, port: Number(imapPort), secure: imapSecure }, smtp: { host: smtpHost, port: Number(smtpPort), secure: smtpSecure }, ...(ePassword.trim() ? { appPassword: ePassword.trim() } : {}) }; }
    if (kind === 'remove-discord') patch.discord = { clearToken: true };
    if (kind === 'phone') { patch.webPhone = { port: Number(phonePort), ...(phoneToken.trim() ? { token: phoneToken.trim() } : {}) }; }
    apply(await requestJson('/api/integrations/save', patch));
    if (patch.discord) { setDToken(''); window.dispatchEvent(new Event('ramo-discord-saved')); }
    if (patch.email) setEPassword('');
    if (patch.webPhone) { setPhoneToken(''); window.dispatchEvent(new Event('ramo-check-phone-session')); }
    return kind === 'remove-discord' ? 'Discord token removed. The bot is off.' : 'Saved.';
  });
  const test = (kind: string) => act('test-' + kind, async () => {
    const result = await requestJson('/api/integrations/test', { kind });
    return kind === 'discord' ? `Token verified for ${result.botName || 'your bot'}.` : `Signed in as ${result.account} (${result.imapHost} / ${result.smtpHost}).`;
  });
  const invite = /^\d+$/.test((dAppId || status?.discord?.appId || '').trim())
    ? `https://discord.com/oauth2/authorize?client_id=${(dAppId || status?.discord?.appId || '').trim()}&scope=bot%20applications.commands&permissions=117760` : '';
  return <section><div className="web-settings-kicker">CONNECTIONS</div><h2>Discord, email & phone</h2>
    <h3>Discord bot</h3>
    <p>{status?.discord?.tokenUnavailable ? 'Saved token could not be opened. Replace it or remove it.' : status?.discord?.hasToken ? `Token saved · ${status.discord.tokenMasked}` : 'No token saved yet.'} Create the bot free at discord.dev → New Application → Bot → Reset Token, turn on <strong>Message Content Intent</strong>, and copy your own user ID (Discord Settings → Advanced → Developer Mode, then right-click your name).</p>
    <label className="web-field">Bot token<input type="password" autoComplete="new-password" value={dToken} onChange={(e) => setDToken(e.target.value)} placeholder="Paste token to replace" /></label>
    <label className="web-field">Application ID<input value={dAppId} onChange={(e) => setDAppId(e.target.value)} placeholder="From General Information" /></label>
    <label className="web-field">Allowed user IDs (one per line)<textarea rows={3} value={dAllowlist} onChange={(e) => setDAllowlist(e.target.value)} /></label>
    <div className="web-inline-actions"><button disabled={!!busy} onClick={() => void save('discord')}>Save Discord</button><button disabled={!!busy || !!dToken.trim() || !status?.discord?.configured} onClick={() => void test('discord')}>Test saved token</button><button disabled={!!busy || !status?.discord?.hasToken} onClick={() => void save('remove-discord')}>Remove token</button>{invite && <a className="web-action-link" href={invite} target="_blank" rel="noreferrer">Invite bot to a server</a>}</div>
    <h3>Email</h3>
    <p>{status?.email?.configured ? `Account: ${status.email.account}` : 'Not set up yet.'} Gmail uses an App Password (Google Account → Security → App passwords). Other providers: change the servers below to your provider’s IMAP/SMTP names.</p>
    <label className="web-field">Email address<input type="email" value={eAccount} onChange={(e) => setEAccount(e.target.value)} /></label>
    <label className="web-field">App password<input type="password" autoComplete="new-password" value={ePassword} onChange={(e) => setEPassword(e.target.value)} placeholder={status?.email?.passwordUnavailable ? 'Saved password unavailable. Replace it.' : status?.email?.hasPassword ? `Saved · ${status.email.passwordMasked}` : 'Paste to save'} /></label>
    <label className="web-field">Receiving server (IMAP)<input value={imapHost} onChange={(e) => setImapHost(e.target.value)} /></label>
    <label className="web-field">Receiving port<input inputMode="numeric" value={imapPort} onChange={(e) => setImapPort(e.target.value)} /></label>
    <label className="web-check-row"><input type="checkbox" checked={imapSecure} onChange={(e) => setImapSecure(e.target.checked)} /><span><strong>Encrypted receiving connection (SSL/TLS)</strong></span></label>
    <label className="web-field">Sending server (SMTP)<input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} /></label>
    <label className="web-field">Sending port<input inputMode="numeric" value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} /></label>
    <label className="web-check-row"><input type="checkbox" checked={smtpSecure} onChange={(e) => setSmtpSecure(e.target.checked)} /><span><strong>Encrypted sending from the first second (SSL/TLS)</strong><small>Leave off for port 587 STARTTLS.</small></span></label>
    <div className="web-inline-actions"><button disabled={busy === 'email'} onClick={() => void save('email')}>Save email</button><button disabled={busy === 'test-email'} onClick={() => void test('email')}>Test connection</button></div>
    <h3>Phone access (Tailscale)</h3>
    <p>{tailscale ? !tailscale.installed ? 'Tailscale is not installed on the PC yet — install it from tailscale.com/download, sign in there and on your phone with the same account.' : tailscale.online ? `Tailscale signed in${tailscale.address ? ` · ${tailscale.address}` : ''}.` : 'Tailscale is installed but not signed in.' : 'Checking Tailscale…'}</p>
    <label className="web-field">Port<input inputMode="numeric" value={phonePort} onChange={(e) => setPhonePort(e.target.value)} /></label>
    <label className="web-field">Access token (optional)<input type="password" autoComplete="new-password" value={phoneToken} onChange={(e) => setPhoneToken(e.target.value)} placeholder={status?.webPhone?.tokenUnavailable ? 'Saved access code unavailable. Replace it.' : status?.webPhone?.hasToken ? `Saved · ${status.webPhone.tokenMasked}` : 'No token'} /></label>
    <div className="web-inline-actions"><button disabled={busy === 'phone'} onClick={() => void save('phone')}>Save phone settings</button></div>
    <p>Turn phone access on or off from the desktop app (Settings → Connections). This page’s address is the Tailscale address shown there.</p>
    {note && <p className="web-inline-notice" role="status">{note}</p>}
  </section>;
}

export function ResourcesSettings({chatId,onState }: {chatId:string; onState: (state: any) => void }) {
  const [resources, setResources] = useState<any>(null);
  const [palette, setPalette] = useState<any>({});
  const [error, setError] = useState('');
  const load = useCallback(async (reload = false) => { try { const [r, p] = await Promise.all([requestJson((reload ? '/api/resources/reload' : '/api/resources')+'?chatId='+encodeURIComponent(chatId), reload ? {} : undefined), requestJson('/api/palette?chatId='+encodeURIComponent(chatId))]); setResources(r); setPalette(p); setError(''); } catch (reason) { setError(message(reason)); } }, []);
  useEffect(() => { void load(); }, [load]);
  const toggle = async (name: string, checked: boolean) => { try { const tools = checked ? [...resources.activeTools, name] : resources.activeTools.filter((tool: string) => tool !== name); onState(await requestJson('/api/tools?chatId='+encodeURIComponent(chatId), { tools })); await load(); } catch (reason) { setError(message(reason)); } };
  return <section><div className="web-settings-kicker">CAPABILITIES</div><h2>Tools, skills & prompts</h2><p>Choose active local tools. Type a prompt as /name followed by its arguments.</p><button onClick={() => void load(true)}>Reload project resources</button>{error && <p className="web-error">{error}</p>}
    {resources?.tools?.map((tool: any) => <label className="web-check-row" key={tool.name}><input type="checkbox" checked={resources.activeTools.includes(tool.name)} onChange={(event) => void toggle(tool.name, event.target.checked)} /><span><strong>{tool.name}</strong><small>{tool.description}</small></span></label>)}
    {!!resources?.skills?.length && <><h3>Skills</h3>{resources.skills.map((skill: any) => <p key={skill.name}><strong>{skill.name}</strong><br /><small>{skill.description}</small></p>)}</>}
    {!!palette?.prompts?.length && <><h3>Prompt templates</h3>{palette.prompts.map((prompt: any) => <p key={prompt.name}><strong>/{prompt.name}</strong> {prompt.argumentHint}<br /><small>{prompt.description}</small></p>)}</>}
    {!!resources?.diagnostics?.length && <><h3>Diagnostics</h3>{resources.diagnostics.map((line: string) => <p className="web-error" key={line}>{line}</p>)}</>}
  </section>;
}

/**
 * The Feed section of the activity view on the web client: the same slim
 * collapsible strip as the desktop, reading the read-only store snapshot.
 * Discord gets no widget - this is web/desktop only.
 */
