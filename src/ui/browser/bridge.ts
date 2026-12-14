/** Shared, typed access to the main-process browser host. No CDP in the renderer. */
import { paneVisibleRect, type PaneBounds, type PaneState, type Rect } from './pane-wire';

export type BrowserBridge = {
  pane: {
    open(bounds: PaneBounds): Promise<PaneState>;
    close(): Promise<PaneState>;
    bounds(bounds: PaneBounds): Promise<PaneState>;
    takeControl(): Promise<PaneState>;
    resume(): Promise<PaneState>;
    state(): Promise<PaneState>;
    onState(callback: (event: unknown) => void): () => void;
  };
  tool(tool: string, args?: Record<string, unknown>): Promise<{ ok?: boolean; data?: string; error?: string }>;
};

export function bridge(): BrowserBridge | null {
  const browser = (window as unknown as { ramoDesktop?: { browser?: BrowserBridge } }).ramoDesktop?.browser;
  return browser?.pane ? browser : null;
}

/** The native child window is parent-relative, so viewport rect is enough. */
export function readBounds(node: Element | null): PaneBounds {
  const rect = node?.getBoundingClientRect();
  if (!rect) return { x: 80, y: 80, width: 900, height: 600 };
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * The bounds the native view may occupy right now: the element rect clipped by
 * every scrolling ancestor and the window, or null when it must hide. A rect
 * whose top scrolled out yields null instead of a pinned top edge.
 */
export function readVisibleBounds(node: Element | null, clips: readonly (Element | null)[] = []): PaneBounds | null {
  const rect = node?.getBoundingClientRect();
  if (!rect) return null;
  const clipRects: Rect[] = [{ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }];
  for (const clip of clips) if (clip) clipRects.push(clip.getBoundingClientRect());
  return paneVisibleRect(rect, clipRects);
}
