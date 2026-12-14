import { useEffect, useRef, useState } from 'react';

const prefix = 'ramo-chat-draft:';

/** Text is local to this client. An in-flight send hides it until the server accepts it. */
export function useChatDraft(id: string) {
  const cache = useRef(new Map<string, string>());
  const pending = useRef(new Map<string, symbol>());
  const [, refresh] = useState(0);
  const redraw = () => refresh(value => value + 1);
  const read = (key: string) => {
    const cached = cache.current.get(key);
    if (cached !== undefined) return cached;
    try { return localStorage.getItem(prefix + key) ?? ''; }
    catch { return ''; }
  };
  const write = (key: string, text: string) => {
    try {
      if (text) localStorage.setItem(prefix + key, text);
      else localStorage.removeItem(prefix + key);
      cache.current.delete(key);
    } catch { cache.current.set(key, text); }
  };
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (!event.key?.startsWith(prefix)) return;
      const key = event.key.slice(prefix.length);
      cache.current.delete(key);
      pending.current.delete(key);
      redraw();
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const setDraft = (text: string | ((previous: string) => string), key = id) => {
    pending.current.delete(key);
    write(key, typeof text === 'string' ? text : text(read(key)));
    redraw();
  };
  const beginSend = (key = id) => {
    const value = read(key);
    if (!value) return (_accepted: boolean) => {};
    const token = Symbol();
    pending.current.set(key, token);
    redraw();
    return (accepted: boolean) => {
      if (pending.current.get(key) !== token) return;
      pending.current.delete(key);
      if (accepted && read(key) === value) write(key, '');
      redraw();
    };
  };
  return { draft: pending.current.has(id) ? '' : read(id), setDraft, beginSend };
}
