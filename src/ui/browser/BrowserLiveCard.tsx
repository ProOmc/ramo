import { useEffect, useRef, useState, type Ref } from 'react';
import { useShell } from '../lib/hooks';
import { bridge, readVisibleBounds } from './bridge';
import { browserCardVisible, normalizeState, PREVIEW_REFRESH_MS, statusFrom, type PaneState } from './pane-wire';
import './browser-live-card.css';

export const CHAT_BROWSER_CARD_ID = 'ramo-chat-browser-card-v1';

/** Pure view: the same live state and screenshot channel as the Browser tab. */
export function BrowserLiveCardView({ state, preview, previewRef, onOpen, error = '', onRetry }: {
  state: PaneState;
  preview: string;
  previewRef?: Ref<HTMLDivElement>;
  onOpen: () => void;
  error?: string;
  onRetry?: () => void;
}) {
  return (
    <aside id={CHAT_BROWSER_CARD_ID} className="ramo-chat-browser-card" aria-label="Live browser view">
      <div className="ramo-chat-browser-head">
        <span className="ramo-chat-browser-icon" aria-hidden="true">◉</span>
        <strong>Browser</strong>
        <span className={`ramo-chat-browser-dot${state.url ? ' live' : ''}`} aria-hidden="true" />
      </div>
      <div className="ramo-chat-browser-status" role="status">
        {state.url ? (state.status || statusFrom(state.lastTool, state.loading)) : 'Opening the browser…'}
      </div>
      <div className="ramo-chat-browser-url" title={state.url}>{state.url || 'Waiting for a page'}</div>
      <div className="ramo-chat-browser-preview" ref={previewRef} aria-label="Live browser page">
        {error
          ? <span className="ramo-chat-browser-error">{error}{onRetry ? <button type="button" onClick={onRetry}>Retry</button> : null}</span>
          : preview ? <img src={preview} alt="Live view of the page Ramo is browsing" /> : <span>Live page preview</span>}
      </div>
      <button type="button" className="ramo-chat-browser-open oc-shell-button" onClick={onOpen}>Open browser</button>
    </aside>
  );
}

/**
 * Chat-inline card. It appears when the agent uses a browser capability (or the
 * real browser host reports a browser tool), and stays live on the same host
 * state and screenshot channel used by the Browser page. Opening it switches
 * to that existing page; it never creates a second browser.
 */
export function BrowserLiveCard() {
  const { browserLive, browserChatId, activeChatId, setPage } = useShell();
  const [state, setState] = useState<PaneState>(() => normalizeState(null));
  const [preview, setPreview] = useState('');
  const [openError, setOpenError] = useState('');
  const [retryKey, setRetryKey] = useState(0);
  const previewNode = useRef<HTMLDivElement>(null);
  // Scoped to the chat that drove the browser, like OpenCode's per-session
  // browser pane: switching chats (or starting a new one) hides it instead of
  // leaving a live BrowserView stuck over the conversation.
  const visible = browserCardVisible({ browserLive, browserChatId, activeChatId, lastTool: state.lastTool });

  // Mount the real BrowserView over the card preview. No second browser and no
  // renderer-side iframe: the pixels are the same host the agent drives.
  //
  // The native view is a child window: it is NOT clipped by the DOM, so its
  // bounds are recomputed every frame and clipped to the chat scroll viewport.
  // That keeps it anchored to the card while the answer streams in above it,
  // while scrolling, and it can never float over the top of the screen; when
  // the card is out of view the view closes and reopens on return.
  useEffect(() => {
    if (!visible || !previewNode.current) return undefined;
    const node = previewNode.current;
    const api = bridge();
    let cancelled = false;
    let opened = false;
    let last = '';
    let clipNode: HTMLElement | null = node.parentElement;
    while (clipNode) {
      const overflow = getComputedStyle(clipNode).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') break;
      clipNode = clipNode.parentElement;
    }
    setOpenError('');
    const tick = () => {
      if (cancelled) return;
      // Clipped to every scrolling ancestor and the window. A card scrolled
      // above the viewport hides the native view instead of pinning its top
      // edge to the screen (the old top-crop artifact).
      const bounds = readVisibleBounds(node, [clipNode]);
      if (!bounds) {
        if (opened) { opened = false; last = ''; void api?.pane.close().catch(() => {}); }
      } else {
        const key = JSON.stringify(bounds);
        if (!opened) {
          opened = true; last = key;
          void api?.pane.open(bounds).catch((reason) => {
            opened = false;
            if (!cancelled) setOpenError(String((reason as { message?: string })?.message || reason || 'The browser could not open.'));
          });
        } else if (key !== last) {
          last = key;
          void api?.pane.bounds(bounds).catch(() => {});
        }
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      void api?.pane.close().catch(() => {});
    };
  }, [visible, retryKey]);

  useEffect(() => {
    const api = bridge();
    if (!api) return undefined;
    void api.pane.state().then(value => setState(normalizeState(value))).catch(() => {});
    return api.pane.onState(event => setState(normalizeState(event)));
  }, []);

  useEffect(() => {
    if (!state.url) { setPreview(''); return undefined; }
    let active = true;
    const refresh = () => {
      void bridge()?.tool('screenshot', {}).then(result => {
        if (active && result?.ok && result?.data) setPreview(`data:image/png;base64,${result.data}`);
      }).catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, PREVIEW_REFRESH_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, [state.url]);

  if (!visible) return null;
  return <BrowserLiveCardView state={state} preview={preview} previewRef={previewNode} onOpen={() => setPage('browser')} error={openError} onRetry={() => setRetryKey((key) => key + 1)} />;
}
