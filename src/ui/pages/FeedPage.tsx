import { useCallback, useEffect, useRef, useState } from 'react';
import {AgentBrowser} from '../AgentViews';
import { renderMarkdown } from '../lib/markdown';

import {
  feedLinks, feedReportMessages, type FeedRunResult, type FeedSnapshot, type FeedReview, type FeedPreferences,
} from '../lib/feed-activity';
import './feed-page.css';

async function webFeed<T>(route:string, body?:object): Promise<T> {
  const response = await fetch(route, body ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {});
  const result = await response.json();
  if (!response.ok) throw Error(result.error || 'Feed request failed.');
  return result;
}
const nativeFeed=()=>window.ramoDesktop?.feed;
const readFeed=(date:string)=>nativeFeed()?.read(date) as Promise<FeedSnapshot> | undefined ?? webFeed<FeedSnapshot>('/api/feed?date='+encodeURIComponent(date));
const emptyPreferences: FeedPreferences = {follow:'',less:''};
const dateLabel=(date:string)=>new Date(date+'T12:00:00').toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric'});

function safeLink(value?: string | null) {
  try {
    const url = new URL(value || '');
    return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined;
  } catch { return undefined; }
}
const runFeed=(model:string)=>nativeFeed()?.run({model}) as Promise<FeedRunResult> | undefined ?? webFeed<FeedRunResult>('/api/feed/run',{model});

function briefingExcerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const opening = text.slice(0, limit + 1);
  const boundary = [...opening.matchAll(/[.!?](?=\s)|;(?=\s)|,(?=\s+(?:with|including|which|while)\b)/g)]
    .filter(match=>(match.index ?? 0) >= limit*0.45).at(-1);
  if (boundary?.index !== undefined) return text.slice(0,boundary.index+(/[.!?]/.test(boundary[0])?1:0));
  const space = opening.lastIndexOf(' ');
  return opening.slice(0,space>0?space:limit).trimEnd()+'…';
}

function ReviewReportItem({ item, refresh }: { item: FeedReview; refresh: () => void }) {
  const [reaction, setReaction] = useState(item.reaction);
  const [note, setNote] = useState(item.note || '');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  useEffect(() => { setReaction(item.reaction); }, [item.reaction]);
  useEffect(() => { setNote(item.note || ''); }, [item.note]);
  const save = async (value: FeedReview['reaction']) => {
    setSaving(true);
    setStatus('');
    try {
      const body = { postId: item.postId, reaction: value, note };
      const native = nativeFeed();
      if (native) await native.rate(body);
      else await webFeed('/api/feed/rate', body);
      setReaction(value);
      setStatus('Review saved for future reports.');
      refresh();
    } catch (reason) {
      setStatus(String((reason as Error)?.message || reason));
    } finally { setSaving(false); }
  };
  const headline = /^\*\*(.*?)\*\*/s.exec(item.text)?.[1] || item.item?.claim;
  const why = /Why it matters for you:\s*([\s\S]*?)(?=\s*(?:\/\s*)?Source:|$)/i.exec(item.text)?.[1]?.trim() || item.item?.application;
  const source = safeLink(item.item?.source_url || /\bSource:\s*(https?:\/\/\S+)/.exec(item.text)?.[1]);
  const post = safeLink(item.item?.url || /\bPost:\s*(https?:\/\/\S+)/.exec(item.text)?.[1]);
  const shortHeadline = headline && briefingExcerpt(headline,125);
  const shortWhy = why && briefingExcerpt(why,250);
  const hasDetails = headline !== shortHeadline || why !== shortWhy;
  return <article className="feed-story">
    {headline ? <>
      <h3>{shortHeadline}</h3>
      {shortWhy && <p className="feed-why"><strong>Why it matters</strong> {shortWhy}</p>}
      {hasDetails && <details className="feed-story-review feed-full-finding">
        <summary>Full finding</summary>
        {headline!==shortHeadline&&<p>{headline}</p>}
        {why!==shortWhy&&<p><strong>Why it matters</strong> {why}</p>}
      </details>}
    </> : <div className="feed-why" dangerouslySetInnerHTML={{__html:renderMarkdown(item.text)}} />}
    <div className="feed-story-links">
      {source && <a href={source} target="_blank" rel="noreferrer">Read source ↗</a>}
      {post && post !== source && <a href={post} target="_blank" rel="noreferrer">{item.postId?.startsWith('web:') ? 'Original article ↗' : 'X post ↗'}</a>}
      {item.item?.verdict === 'partly_true' && <span>Partly confirmed</span>}
    </div>
    {item.postId && <details className="feed-story-review">
      <summary>{reaction === 'up' ? 'Review · More like this' : reaction === 'down' ? 'Review · Less like this' : 'Review item'}</summary>
      <div className="feed-row">
        <button className="feed-button" type="button" disabled={saving} aria-pressed={reaction === 'up'} onClick={() => void save(reaction === 'up' ? null : 'up')}>More like this</button>
        <button className="feed-button" type="button" disabled={saving} aria-pressed={reaction === 'down'} onClick={() => void save(reaction === 'down' ? null : 'down')}>Less like this</button>
      </div>
      <label>Add a note <textarea value={note} onChange={event=>setNote(event.target.value)} rows={2} maxLength={400} /></label>
      <button className="feed-button" type="button" disabled={saving || note === (item.note || '')} onClick={() => void save(reaction)}>Save note</button>
      {status && <p className="feed-muted" role="status">{status}</p>}
    </details>}
  </article>;
}

function Interests({current,refresh}:{current:FeedPreferences;refresh:()=>void}) {
  const [draft,setDraft]=useState(current);
  const [saving,setSaving]=useState(false);
  const [status,setStatus]=useState('');
  useEffect(()=>setDraft(current),[current.follow,current.less]);
  const edit=(key:keyof FeedPreferences,value:string)=>{
    setDraft(previous=>({...previous,[key]:value}));setStatus('');
  };
  const save=async(event:React.FormEvent)=>{
    event.preventDefault();setSaving(true);setStatus('');
    try {
      const native=nativeFeed();
      const saved= native ? await native.preferences(draft) : await webFeed<FeedPreferences>('/api/feed/preferences',draft);
      setDraft(saved);setStatus('Interests saved.');refresh();
    } catch(reason) {setStatus(reason instanceof Error?reason.message:String(reason))}
    finally{setSaving(false)}
  };
  return <details className="feed-disclosure">
    <summary>Your interests</summary>
    <form className="feed-interests" onSubmit={save}>
      <p>Add one topic per line. Specific requests help Ramo find better matches.</p>
      <label>What to follow<textarea rows={3} maxLength={1250} value={draft.follow}
        placeholder="Example: Local models that fit on my GPU" onChange={event=>edit('follow',event.target.value)} /></label>
      <label>What to see less of<textarea rows={2} maxLength={1250} value={draft.less}
        placeholder="Example: Cloud models without a free tier" onChange={event=>edit('less',event.target.value)} /></label>
      <button type="submit" disabled={saving||draft.follow===current.follow&&draft.less===current.less}>Save interests</button>
      {status&&<p role="status">{status}</p>}
      <p>Reviews here and reactions in Discord also help Ramo choose future stories.</p>
    </form>
  </details>;
}

export function FeedPage() {
  const [data, setData] = useState<FeedSnapshot | null>(null);
  const [date,setDate]=useState('');
  const [browserOpen,setBrowserOpen]=useState(false);
  const currentDate=useRef(date);
  currentDate.current=date;
  const [error, setError] = useState('');
  const [loadError,setLoadError]=useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const analystModel='qwen4-basalt';
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(() => {
    const reading=currentDate.current;
    void readFeed(reading)
      .then((value) => { if (mounted.current && currentDate.current===reading) { setData(value); setLoadError(''); } })
      .catch((reason) => { if (mounted.current && currentDate.current===reading) setLoadError(String((reason as { message?: string })?.message || reason)); });
  }, []);

  // The page is only mounted while open, so polling while mounted is the
  // "live" view; unmounting stops it.
  useEffect(() => {
    load();
    const timer = window.setInterval(load, 5000);
    return () => window.clearInterval(timer);
  }, [date,load]);

  const generate = () => {
    setDate('');
    setBusy(true);
    setNotice('');
    setError('');
    void runFeed(analystModel)
      .then((result) => {
        if (!mounted.current) return;
        if(result.status==='error')setError(result.reason||'Could not create a report.');
        else if(result.report?.messages?.length)setNotice(result.delivered ? 'Report ready and sent to Discord.' :
          result.delivery==='queued' ? 'Report ready and queued for Discord.' : 'Report ready.');
        else setNotice(result.reason||'No new report was saved.');
        load();
      })
      .catch((reason) => { if (mounted.current) setError(String((reason as { message?: string })?.message || reason)); })
      .finally(() => { if (mounted.current) setBusy(false); });
  };

  const links = feedLinks(data);
  const messages = feedReportMessages(data);
  const report = data?.report;
  const job = data?.job;
  const working = busy || !!job || !!data?.locked;
  const stages: Record<string,string> = {
    'loading-model':'Getting Ramo ready…',
    collecting:'Looking for new stories…',
    analyzing:'Checking sources and writing your report…',
  };
  const progress = job?.status==='queued' ? 'Report queued.'
    : job?.status==='cancelling' ? 'Stopping report…' : stages[job?.phase||''] || 'Preparing your report…';
  return <main className={nativeFeed() ? 'ramo-chat-scroll oc-page-scroll feed-page' : 'web-settings feed-page'}>
    <div className="feed-edition">
      <header className="feed-edition-header">
        <div><h1>Daily report</h1>{report?.date && <p className="feed-date">{dateLabel(report.date)}</p>}</div>
        <button type="button" className="feed-primary" disabled={working} onClick={generate}>Generate daily report</button>
      </header>
      {loadError&&<p role="alert" className="feed-page-error">Could not refresh Feed. {loadError}</p>}
      {error&&<p role="alert" className="feed-page-error">{error}</p>}
      {(working||notice)&&<p role="status" className="feed-progress">{working?progress:notice}</p>}
      <div className="feed-edition-controls">
        <Interests current={data?.preferences||emptyPreferences} refresh={load} />
        {!!data?.dates && data.dates.length>1 && <label className="feed-archive">Report date
          <select value={date} onChange={event=>setDate(event.target.value)}>
            <option value="">Latest</option>
            {data.dates.filter((day,index)=>index!==0||day===date).map(day=><option key={day} value={day}>{dateLabel(day)}</option>)}
          </select>
        </label>}
      </div>
      {!data&&!loadError&&<p className="feed-empty">Loading your latest report…</p>}
      {data&&!messages.length&&<p className="feed-empty">Generate a report to see the latest stories here.</p>}
      {!!messages.length&&<section aria-label="Report stories" className="feed-stories">
        {(report?.entries?.length ? report.entries : messages.map((text):FeedReview=>({text,reaction:null}))).map((item,index)=>
          <ReviewReportItem key={item.postId||index} item={item} refresh={load} />)}
      </section>}
      <details className="feed-disclosure feed-activity" onToggle={event=>{if(!event.currentTarget.open)setBrowserOpen(false)}}>
        <summary>Feed activity</summary>
        <details className="feed-disclosure" open={browserOpen} onToggle={event=>setBrowserOpen(event.currentTarget.open)}>
          <summary>Watch the browser</summary>
          {browserOpen&&<AgentBrowser startUrl="https://x.com/home" />}
        </details>
        <details className="feed-disclosure">
          <summary>Saved links</summary>
          {links.length?<ul className="feed-saved-links">{links.map(link=><li key={link.postId}>
            <a href={safeLink(link.url)} target="_blank" rel="noreferrer">{link.claim||link.author||link.url}</a>
          </li>)}</ul>:<p>Nothing saved yet.</p>}
        </details>
        <details className="feed-disclosure">
          <summary>Run details</summary>
          {data?.runs?.length?<ul className="feed-run-details">{[...data.runs].reverse().slice(0,12).map((line,index)=>
            <li key={index}>{line}</li>)}</ul>:<p>No runs yet.</p>}
        </details>
      </details>
    </div>
  </main>;
}
