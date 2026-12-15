import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShell } from '../lib/hooks';
import { Turn } from './Turn';
import { assistantApi, currentModelName, type ChatRecord } from '../lib/chat';
import { attemptPartialText, chatTitle, filterAndSortChats, relativeChatDate, sameText, transcriptMatches } from '../lib/conversations';
import { gatherInlineRuns, type ActivityRun } from '../lib/activity';
import { Core, CoreReadout, useCoreStatus } from '../layout/Core';
import { ActivityTimeline } from './ActivityTimeline';
import { renderMarkdown } from '../lib/markdown';
import { FileCards } from './FileCards';
import { BrowserLiveCard } from '../browser/BrowserLiveCard';
import { ChatWelcome } from './ChatWelcome';
import { copyText } from '../lib/clipboard';

function Welcome() {
  const { chatVersion, bumpChat, setPage, showToast, endDraftChat } = useShell();
  const assistant = assistantApi() as {
    selectChatSession?: (id:string)=>Promise<string>;
    engine?: {store?:{data?:{chats?:ChatRecord[];activeChatId?:string}}};
  } | undefined;
  const store = assistant?.engine?.store?.data;
  const chats = store?.chats || [];
  const active = store?.activeChatId || 'main';
  const recent = useMemo(() => filterAndSortChats(chats, {visibility:'active',activeId:active})
    .filter(chat=>chat.id!==active && chat.messages?.length).slice(0,3)
    .map(chat=>({id:chat.id,title:chatTitle(chat),date:relativeChatDate(Number(chat.updated??chat.created??0),Date.now())})),
  [chats,active,chatVersion]);

  const openChat=async(id:string)=>{
    try {endDraftChat();await assistant?.selectChatSession?.(id);bumpChat();setPage('home')}
    catch(error){showToast(error instanceof Error?error.message:String(error))}
  };
  return <ChatWelcome recent={recent} onOpen={id=>void openChat(id)} />;
}

export function HomePage() {
  const [coreOpen, setCoreOpen] = useState(false);
  const [homeOpen, setHomeOpen] = useState(true);
  const [wideHome, setWideHome] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!shell.current) return;
    const observer = new ResizeObserver(([{contentRect}]) => {
      // Measure the space remaining after the sidebar and composer, not the screen.
      setWideHome(contentRect.width >= 660 && contentRect.height >= 420);
    });
    observer.observe(shell.current);
    return () => observer.disconnect();
  }, []);
  const core = useCoreStatus();

  const { draftChat, draftModel, messages, busy, liveText, liveThinking, chatVersion, activeChatId, pendingUser, pendingChatId, pendingAttachments, chat } = useShell();
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const stickRef = useRef(true);
  const lengthRef = useRef(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [showJump, setShowJump] = useState(false);
  const matches = useMemo(() => transcriptMatches(messages, searchQuery), [messages, searchQuery]);
  const currentMatch = matches.length ? matches[Math.min(cursor, matches.length - 1)] : undefined;

  useEffect(() => {
    const host = scrollRef.current;
    if (!host) return undefined;
    // Delegated copy for code blocks rendered via dangerouslySetInnerHTML.
    const onClick = (event: Event) => {
      const button = (event.target as HTMLElement | null)?.closest?.('[data-oc-copy-code]') as HTMLElement | null;
      if (!button) return;
      event.preventDefault();
      const block = button.closest('.oc-code-block');
      const code = block?.querySelector('pre code')?.textContent ?? '';
      if (!code) return;
      void copyText(code).then(() => {
        const previous = button.textContent ?? 'Copy block';
        button.textContent = 'Copied!';
        button.classList.add('is-copied');
        window.setTimeout(() => { button.textContent = previous; button.classList.remove('is-copied'); }, 1600);
      }).catch(() => { /* clipboard unavailable */ });
    };
    host.addEventListener('click', onClick);
    return () => host.removeEventListener('click', onClick);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    let lastTop = el.scrollTop;
    const onScroll = () => {
      const top = el.scrollTop;
      const distance = el.scrollHeight - top - el.clientHeight;
      // Any upward scroll releases the stick immediately, even a few px;
      // scrolling back to the very bottom re-engages it. (The old 240px
      // threshold meant streaming updates always won the race back down.)
      if (top < lastTop - 2) stickRef.current = false;
      else if (distance <= 24) stickRef.current = true;
      lastTop = top;
      setShowJump(!stickRef.current);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    lengthRef.current = messages.length;
    return () => el.removeEventListener('scroll', onScroll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const grew = messages.length > lengthRef.current;
    const streamingNow = busy && (liveText.length > 0 || liveThinking.length > 0);
    lengthRef.current = messages.length;
    if (stickRef.current && (grew || streamingNow)) el.scrollTop = el.scrollHeight;
  }, [messages.length, liveText, liveThinking, chatVersion]);

  useEffect(() => {
    // Each conversation owns its own scroll/search position. Switching chats
    // starts at the latest message rather than inheriting the previous one.
    stickRef.current = true;
    lengthRef.current = messages.length;
    setShowJump(false);
    setSearchOpen(false);
    setCursor(0);
    const el = scrollRef.current;
    if (el) el.scrollTop = messages.length ? el.scrollHeight : 0;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId, draftChat]);
  useEffect(() => { setCursor(0); }, [searchQuery]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setSearchOpen(true);
        window.setTimeout(() => searchRef.current?.focus(), 0);
      } else if (event.key === 'Escape' && searchOpen) {
        event.preventDefault();
        setSearchOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [searchOpen]);

  const goToMatch = (index: number, nextCursor: number) => {
    setCursor(nextCursor);
    const host = scrollRef.current;
    const node = host?.querySelector(`[data-oc-turn-index="${index}"]`);
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    node?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
  };
  const nextMatch = (direction: number) => {
    if (!matches.length || currentMatch === undefined) return;
    const current = matches.indexOf(currentMatch);
    const next = (current + direction + matches.length) % matches.length;
    goToMatch(matches[next], next);
  };
  const scrollToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    setShowJump(false);
    stickRef.current = true;
  };

  const sessionChatId = assistantApi()?.session?.chatId;
  const liveHere = !!sessionChatId && sessionChatId === activeChatId;
  // The in-flight user message survives chat switches two ways: the optimistic
  // row for this app run, and the persisted attempt (updated as the turn
  // streams) so returning to the chat still shows what was sent.
  const pendingHere = !!pendingUser && (!pendingChatId || pendingChatId === activeChatId);
  const attempt = chat?.attempt;
  const attemptState = String(attempt?.status || '');
  const attemptShown = ['running', 'interrupted', 'failed', 'partial'].includes(attemptState);
  const attemptUser = attemptShown ? String(attempt?.user || '') : '';
  // The attempt is a fallback for a message not in the transcript yet; once the
  // turn is persisted it must not render a second copy at the end.
  // A stored attempt is only a fallback for a message the transcript does not
  // already contain.
  const attemptAlreadyShown = !!attemptUser && messages.some((message) => sameText(message.user, attemptUser));
  const attemptFallback = attemptUser && !attemptAlreadyShown ? attemptUser : null;
  const inFlightUser = pendingHere ? pendingUser : (liveHere || (attemptShown && attemptState !== 'running')) ? attemptFallback : null;
  // Partial retention: a stopped or failed turn keeps the text it produced -
  // but only while the turn has no saved answer. The saved answer sits on the
  // same row as its user message, and the partial's segments are concatenated
  // without separators, so the answer check and the text match live in one
  // tested helper (attemptPartialText).
  const attemptPartial = attemptPartialText(messages, attempt);
  const attemptError = attemptState === 'failed' ? String(attempt?.error || 'The model couldn’t answer. Try again or switch models.') : '';
  const empty = messages.length === 0 && !(busy && liveHere) && !(inFlightUser && (!sessionChatId || liveHere)) && !(liveHere && (liveText || liveThinking));
  const showCore = empty ? (wideHome || homeOpen) : coreOpen;
  const chatModel = (draftChat ? draftModel : undefined) ?? currentModelName();
  const liveRun = (assistantApi() as { session?: { turn?: { activity?: ActivityRun } } } | undefined)?.session?.turn?.activity;
  const liveRows = liveRun ? gatherInlineRuns(activeChatId, messages, liveRun) : [];
  const liveRunRow = liveRows.find((row) => row.index === messages.length);
  const showActivity = busy && !!liveRunRow;
  const streaming = busy && (liveText.length > 0 || liveThinking.length > 0);

  return (
    <div ref={shell} className={"ramo-chat-shell" + (empty && wideHome ? " ramo-classic-home" : "")}>
      <div className="oc-chat-workspace-bar">
        <div className="ramo-chat-title"><strong>{(chat && chat.title && messages.length) ? chatTitle(chat) : 'Ramo'}</strong></div>
        <div className="oc-chat-workspace-actions">
          {messages.length > 0 ? (
            <button type="button" className="oc-transcript-find" title="Search this conversation (Ctrl+F)" aria-label="Search this conversation" aria-expanded={searchOpen} onClick={() => { setSearchOpen((open) => !open); if (!searchOpen) window.setTimeout(() => searchRef.current?.focus(), 0); }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><circle cx="10.6" cy="10.6" r="6.4"/><path d="m15.2 15.2 5 5"/></svg>
            </button>
          ) : null}
          <CoreReadout reading={core} open={showCore} onToggle={() => empty ? setHomeOpen(!homeOpen) : setCoreOpen(!coreOpen)} />
        </div>
      </div>
      {!empty && coreOpen && <Core {...core} />}
      {empty && wideHome && <Core key="classic" {...core} home chatModel={chatModel} />}
      {searchOpen ? (
        <div className="oc-transcript-search" role="search">
          <input ref={searchRef} spellCheck={false} value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} onKeyDown={(event) => {
            if (event.key === 'Enter') { event.preventDefault(); nextMatch(event.shiftKey ? -1 : 1); }
            if (event.key === 'Escape') { event.preventDefault(); setSearchOpen(false); }
          }} placeholder="Find in this chat" aria-label="Find in this chat" />
          <span className="oc-transcript-search-count" aria-live="polite">{searchQuery.trim() ? (matches.length ? `${Math.min(cursor + 1, matches.length)} of ${matches.length}` : 'No matches') : 'Type to search'}</span>
          <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={!matches.length} onClick={() => nextMatch(-1)}>↑</button>
          <button type="button" aria-label="Next match" title="Next match (Enter)" disabled={!matches.length} onClick={() => nextMatch(1)}>↓</button>
          <button type="button" aria-label="Close conversation search" title="Close (Esc)" onClick={() => setSearchOpen(false)}>×</button>
        </div>
      ) : null}
      <div className="ramo-chat-scroll" ref={scrollRef}>
        <div className="ramo-reading">
          {empty && !wideHome && (homeOpen
            ? <div className="ramo-home-core"><Core {...core} chatModel={chatModel} /></div>
            : <Welcome />)}
          {messages.map((message, index) => (
            <div key={`${message.at ?? 'm'}-${index}`} className={currentMatch === index ? 'oc-search-current' : undefined}>
              <Turn message={message} index={index} />
            </div>
          ))}
          <BrowserLiveCard />
          {inFlightUser && (!sessionChatId || liveHere) ? (
            <article className="ramo-w-chat user ramo-w-pending" data-pending="true">
              <div className="oc-speaker">{pendingHere ? 'Sending…' : attemptState === 'running' ? 'In progress' : 'Incomplete'}</div>
              <div className="oc-response-body"><div dangerouslySetInnerHTML={{ __html: renderMarkdown(inFlightUser) }} /></div>
              {pendingHere && pendingAttachments.length ? <div className="oc-pending-attachments">{pendingAttachments.map((file, at) => <span key={at} className="oc-pending-attachment" data-kind={file.kind}>{file.name}</span>)}</div> : null}
            </article>
          ) : null}
          {attemptPartial || attemptError ? (
            <article className="ramo-w-chat assistant ramo-w-attempt" data-attempt="true">
              <div className="oc-speaker">{attemptState === 'failed' ? 'Reply failed' : 'Reply stopped'}</div>
              <div className="oc-response-body">
                {attemptError && <p role="alert">{attemptError}</p>}
                {attemptPartial && <div dangerouslySetInnerHTML={{ __html: renderMarkdown(attemptPartial) }} />}
              </div>
            </article>
          ) : null}
          {busy && liveHere && !streaming && !showActivity ? (
            <div className="oc-working-note" role="status"><span className="oc-working-dot" aria-hidden="true" />Ramo is working…</div>
          ) : null}
          {busy && liveHere && (streaming || showActivity) ? (
            <article className="ramo-w-chat assistant ramo-w-chat-live" data-oc-turn-index={String(messages.length)}>
              
              <div className="oc-response-body">
                {liveText ? <div className="oc-live-text" dangerouslySetInnerHTML={{ __html: renderMarkdown(liveText) }} /> : null}
                {showActivity ? <ActivityTimeline run={liveRunRow} busy /> : null}
              </div>
            </article>
          ) : null}
          <FileCards />
        </div>
      </div>
      {!empty && showJump ? <button type="button" className="oc-jump-latest" onClick={scrollToLatest} title="Jump to the latest message">↓ Latest</button> : null}
    </div>
  );
}
