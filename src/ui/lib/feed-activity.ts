/**
 * The Feed section of the live activity view: what the pipeline saved, where
 * each link lives in the store, and what happened overnight.
 *
 * Pure formatting over the read-only snapshot from the feed store. No window,
 * DOM or model access, so the model-free suite checks it directly, and the
 * same module serves the desktop and web views (Discord gets no widget).
 */

export interface FeedQueueRow {
  post_id?: string; url?: string; author?: string; found_by?: string;
  query?: string | null; liked?: boolean; saved_at?: string; collector_note?: string;
}
export interface FeedItemRow {
  post_id?: string; url?: string; claim?: string; verdict?: string;
  source_url?: string | null; application?: string; importance?: number;
  action?: string; topic?: string; date?: string; rank?: number;
}
export interface FeedSeenRow { status?: string; date?: string; verdict?: string; canonical_post_id?: string }
export type FeedPreferences = { follow: string; less: string };
export type FeedReview = { text: string; item?: FeedItemRow; postId?: string; reaction: 'up' | 'down' | null; note?: string };

export interface FeedSnapshot {
  dates?: string[];
  preferences?: FeedPreferences;
  job?: { status: string; phase?: string } | null;
  root?: string;
  counts?: { queued?: number; pending?: number; analyzed?: number; seen?: number; merged?: number; indexed?: number };
  queue?: FeedQueueRow[];
  queueTruncated?: boolean;
  items?: FeedItemRow[];
  itemsTruncated?: boolean;
  seen?: Record<string, FeedSeenRow>;
  index?: { generated_at?: string | null; items?: FeedItemRow[] } | null;
  runs?: string[];
  report?: { date?: string; sent_at?: string | null; messages?: string[]; text?: string; entries?: FeedReview[] } | null;
  locked?: boolean;
  lockPid?: number | null;
}

export interface FeedLinkView {
  postId: string;
  url: string;
  author: string;
  foundBy: string;
  liked: boolean;
  note: string;
  savedAt: string;
  /** The store file this link is recorded in right now. */
  location: string;
  verdict: string;
  claim: string;
  application: string;
  sourceUrl: string;
  action: string;
  importance: number | null;
  mergedInto: string;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));

/** One row per saved link, joined with its verdict and store location. */
export function feedLinks(snapshot: FeedSnapshot | null | undefined): FeedLinkView[] {
  const seen = snapshot?.seen || {};
  const items = new Map((snapshot?.items || []).map((item) => [text(item.post_id), item]));
  const links: FeedLinkView[] = [];
  for (const row of snapshot?.queue || []) {
    const postId = text(row.post_id).trim();
    if (!postId) continue;
    const item = items.get(postId);
    const state = seen[postId] || {};
    const importance = Number(item?.importance);
    links.push({
      postId,
      url: text(row.url || item?.url),
      author: text(row.author),
      foundBy: text(row.found_by),
      liked: row.liked === true,
      note: text(row.collector_note),
      savedAt: text(row.saved_at),
      location: item ? 'items.jsonl' : 'queue.jsonl',
      verdict: text(item?.verdict || state.verdict),
      claim: text(item?.claim),
      application: text(item?.application),
      sourceUrl: text(item?.source_url),
      action: text(item?.action),
      importance: Number.isFinite(importance) ? importance : null,
      mergedInto: text(state.canonical_post_id),
    });
  }
  return links;
}

/** The last runs.log line, split into its timestamp and its text. */
export function feedLastRun(snapshot: FeedSnapshot | null | undefined): { date: string; time: string; line: string } | null {
  const line = (snapshot?.runs || []).at(-1) || '';
  if (!line.trim()) return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(.*)$/.exec(line.trim());
  return match ? { date: match[1], time: match[2].slice(0, 8), line: match[3] } : { date: '', time: '', line: line.trim() };
}

/**
 * Links saved but not yet analyzed, on the same terms as the runner: a post
 * is accounted for when its id is in seen.json (analyzed or merged) OR in
 * items.jsonl (the crash-between-writes window where the item landed but
 * seen.json did not). Queue rows are deduped by post id — the runner
 * analyzes each waiting post once even if the queue holds it twice.
 */
export function feedPendingCount(snapshot: FeedSnapshot | null | undefined): number {
  if (typeof snapshot?.counts?.pending === 'number') return snapshot.counts.pending;
  const accounted = new Set<string>(Object.keys(snapshot?.seen || {}));
  for (const item of snapshot?.items || []) {
    const id = text(item.post_id).trim();
    if (id) accounted.add(id);
  }
  const queueIds = new Set<string>();
  for (const row of snapshot?.queue || []) {
    const id = text(row.post_id).trim();
    if (id) queueIds.add(id);
  }
  if (queueIds.size && !snapshot?.queueTruncated) {
    return [...queueIds].filter((id) => !accounted.has(id)).length;
  }
  const seenCount = Number(snapshot?.counts?.seen) || 0;
  return Math.max(0, (Number(snapshot?.counts?.queued) || 0) - Math.max(accounted.size, seenCount));
}

/**
 * The collapsed one-liner. Always present, even on an empty feed: the owner
 * could not find the generator when an idle feed hid the strip entirely,
 * so the entry point stays visible and says what it does.
 */
export function feedStrip(snapshot: FeedSnapshot | null | undefined): string {
  const counts = snapshot?.counts || {};
  const queued = Number(counts.queued) || 0;
  const analyzed = Number(counts.analyzed) || 0;
  const merged = Number(counts.merged) || 0;
  const waiting = feedPendingCount(snapshot);
  const last = feedLastRun(snapshot);
  if (!queued && !analyzed && !last) return 'Feed · daily report generator';
  const parts = ['Feed', `${queued} saved`, `${analyzed} analyzed`];
  if (waiting) parts.push(`${waiting} waiting`);
  if (merged) parts.push(`${merged} merged`);
  if (snapshot?.locked) parts.push('run in progress');
  else if (last) parts.push(`last run ${last.date ? last.date.slice(5) + ' ' : ''}${last.time}`.trim());
  return parts.join(' · ');
}

/** The store rows shown in the expanded view: file, what it holds, where it is. */
export function feedStoreRows(snapshot: FeedSnapshot | null | undefined, root = ''): Array<{ file: string; count: string; path: string }> {
  const counts = snapshot?.counts || {};
  const report = snapshot?.report;
  const join = (name: string) => (root ? `${root}\\${name}` : name);
  return [
    { file: 'queue.jsonl', count: `${Number(counts.queued) || 0} saved link(s)`, path: join('queue.jsonl') },
    { file: 'items.jsonl', count: `${Number(counts.analyzed) || 0} analyzed item(s)`, path: join('items.jsonl') },
    { file: 'seen.json', count: `${Number(counts.seen) || 0} post id(s)${Number(counts.merged) ? `, ${Number(counts.merged)} merged` : ''}`, path: join('seen.json') },
    { file: 'feed-index.json', count: `${Number(counts.indexed) || 0} ranked item(s)`, path: join('feed-index.json') },
    { file: 'runs.log', count: `${(snapshot?.runs || []).length} recent run line(s)`, path: join('runs.log') },
    { file: 'reports/', count: report?.date ? `latest ${report.date}` : 'no report yet', path: join('reports') },
  ];
}

/** Report text exactly as sent, one entry per Discord message. */
export function feedReportMessages(snapshot: FeedSnapshot | null | undefined): string[] {
  const messages = snapshot?.report?.messages;
  if (Array.isArray(messages) && messages.length) return messages.map(text);
  const body = text(snapshot?.report?.text);
  return body ? body.split(/\n\n(?=Ramo Feed ·|\*\*)/) : [];
}

export interface FeedRunResult {
  status?: string; reason?: string; items?: number; merged?: number; xStatus?: string;
  failed?: Array<{ post_id?: string; error?: string }>;
  date?: string; model?: string; delivered?: boolean; delivery?: string; pending?: number;
  report?: { date?: string; messages?: string[] } | null;
}

/** The one-line outcome of a Generate run, shown where the button lives. */
export function feedRunNotice(result: FeedRunResult | null | undefined): string {
  if (!result) return '';
  if (result.status === 'noop') return result.reason || 'Nothing waiting to analyze.';
  if (result.status === 'error') return result.reason || 'Daily report generation failed.';
  if (result.status === 'running') return 'A feed run is already in progress.';
  if (result.status === 'skipped') return 'Another run holds the feed store right now — try again in a moment.';
  const failed = result.failed?.length || 0;
  // An all-failed run writes no report (see feed-run): say so plainly instead
  // of dressing it up as a quiet day.
  if (!result.report && !(Number(result.items) || 0) && !(Number(result.merged) || 0) && failed > 0) {
    return `Run failed: all ${failed} waiting link(s) failed — no report was sent; they stay queued for the next run.`;
  }
  const parts = [
    `Daily report ${result.date || ''}`.trim(),
    `${Number(result.items) || 0} item(s)`,
    `${Number(result.merged) || 0} merged`,
    `${failed} failed`,
  ];
  if (result.xStatus && result.xStatus !== 'logged_in') parts.push('X home ' + result.xStatus.replaceAll('_',' '));
  return `${parts.join(' · ')}${result.delivered ? ' · sent to Discord' : result.delivery === 'queued' ? ' · queued for Discord' : result.delivery ? ' · Discord delivery '+result.delivery : ''}${result.model ? ` · ${result.model}` : ''}`;
}
