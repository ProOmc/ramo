'use strict';
/**
 * Ramo in-app browser host — step 1 of docs/agent-browser-plan.md.
 *
 * Runs in the Electron main process only. It owns one BrowserView in an
 * isolated persistent session, attached to the app window when the Browser
 * tab is visible, and exposes seven typed operations to the worker through
 * the session service's /browser route. The view has no window chrome of its
 * own: the page is part of the app, so clicks and keystrokes stay in Ramo.
 * There is no `eval` operation, no external-window escape, and no second
 * agent loop: the kernel keeps owning the turn, this module only drives a page.
 *
 * Derived from Ramo's own plan (docs/agent-browser-plan.md). No third-party
 * browser-automation dependency is used; all control goes through CDP.
 */

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const TOOLS = Object.freeze(['navigate', 'snapshot', 'click', 'type', 'read', 'screenshot', 'wait', 'links', 'scroll']);
const DENIED_PERMISSIONS = Object.freeze(['openExternal', 'notifications', 'display-capture', 'media']);
const DEFAULT_BROWSER_URL = 'https://www.google.com';

function fail(message) {
  throw new Error(message);
}

/**
 * Local-only sanitisation of extracted units. Page text is untrusted data:
 * hidden text, scripts, styles, comments and markup are removed before it is
 * handed to the worker. This is pure so the model-free suite can check it.
 */
function sanitizeUnits(units) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(units) ? units : []) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = ['heading', 'text', 'control'].includes(String(raw.kind)) ? String(raw.kind) : '';
    if (!kind) continue;
    if (raw.hidden || raw.ariaHidden) continue;
    let text = String(raw.text ?? '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text || /^(script|style)\b/i.test(text)) continue;
    const domPath = String(raw.domPath ?? '').slice(0, 500);
    const selector = String(raw.selector ?? '').slice(0, 300);
    const key = `${kind}|${text}|${domPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, text: text.slice(0, 4000), domPath, selector, role: String(raw.role ?? '').slice(0, 40) });
  }
  return out;
}

/** Escape an id for a CSS selector without relying on a DOM global in main. */
function cssId(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, ch => '\\' + ch);
}

/** Allow web pages and local artifacts; every other scheme is refused in code. */
function safeUrl(raw) {
  const value = String(raw || '').trim();
  let url;
  try { url = new URL(value); } catch { fail('A full http(s) or file URL is required'); }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) fail('Only http, https and file URLs are allowed');
  return url.toString();
}

/**
 * The DOM backend id for an accessibility node. AX `nodeId` is a string in
 * the AX id space — DOM commands reject it ("int32 expected") and even
 * numeric coercion finds no DOM node there. `backendDOMNodeId` is the id
 * every DOM.* command accepts (as the `backendNodeId` parameter).
 */
function backendIdForAxNode(node) {
  if (typeof node?.backendDOMNodeId === 'number') return node.backendDOMNodeId;
  const numeric = Number(node?.nodeId);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

/**
 * CDP addressing params for a stored ref target: backend ids address their
 * node directly; CSS-selector targets (reader extraction) return null here
 * and are resolved through DOM.querySelector by the caller.
 */
function refTargetParams(target) {
  if (typeof target === 'number' && Number.isFinite(target)) return { backendNodeId: target };
  if (typeof target === 'string' && /^\d+$/.test(target.trim())) return { backendNodeId: Number(target.trim()) };
  return null;
}

/**
 * Compact accessibility outline with inline refs, plus the ref map it minted.
 * Eligible controls always get a line and an `eN` ref (name-less ones read
 * `(no name)` — icon buttons must not vanish); other named roles render
 * ref-less. Refs map to backendDOMNodeId (see backendIdForAxNode) and name
 * keys alias the first match, mirroring the web host snapshot format.
 */
const AX_REF_ROLES = new Set(['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'heading']);
/** First descendant static text of a nameless container (listitem/article). */
function axSubtreeText(node, byId, cap = 120) {
  let out = '';
  const seen = new Set();
  const stack = [...(node.childIds || [])];
  while (stack.length && out.length < cap) {
    const id = stack.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const child = byId.get(id);
    if (!child) continue;
    const childRole = child.role && child.role.value;
    if (childRole === 'StaticText' || childRole === 'Text') out += ` ${String((child.name && child.name.value) || '')}`;
    else if (child.childIds) stack.push(...child.childIds);
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, cap);
}
function buildAxSnapshot(tree, limit = 400) {
  const refs = new Map();
  const out = [];
  let index = 0;
  const byId = new Map((tree.nodes || []).map((node) => [String(node.nodeId), node]));
  for (const node of tree.nodes || []) {
    if (node.ignored) continue;
    const role = node.role && node.role.value;
    if (!role || role === 'generic' || role === 'none') continue;
    if (['StaticText', 'Text', 'InlineTextBox', 'image'].includes(role)) continue;
    const name = String((node.name && node.name.value) || '').trim();
    if (AX_REF_ROLES.has(role)) {
      const key = `e${++index}`;
      const stored = backendIdForAxNode(node) ?? node.nodeId;
      refs.set(key, stored);
      if (name) {
        const nameKey = name.slice(0, 80);
        if (!refs.has(nameKey)) refs.set(nameKey, stored);
      }
      const state = (node.properties || []).filter((prop) => prop.name === 'disabled' || prop.name === 'checked').filter((prop) => prop.value && prop.value.value === true).map((prop) => prop.name);
      out.push(`${role}: ${name ? name.slice(0, 200) : '(no name)'} [${key}]${state.length ? ` (${state.join(', ')})` : ''}`);
    } else {
      const text = name || ((role === 'listitem' || role === 'article') ? axSubtreeText(node, byId) : '');
      if (!text) continue;
      out.push(`${role}: ${text.slice(0, 200)}`);
    }
    if (out.length >= limit) break;
  }
  return { outline: out.join('\n') || '(no accessible controls found)', refs };
}

/** Bare hostnames ("example.com", "localhost:3000") get an https:// scheme; anything already schemed passes through for safeUrl to judge. */
function normalizeNavigateUrl(raw) {
  const value = String(raw || '').trim();
  if (!value || value === 'about:blank') return value;
  return /:\/\//.test(value) ? value : `https://${value}`;
}

function createBrowserHost({ app, userDataDir }) {
  const { BrowserView, session } = require('electron');
  const root = String(userDataDir || (app && app.getPath ? app.getPath('userData') : ''));
  if (!root) fail('A user data directory is required for the isolated browser profile');
  const profileDir = path.join(root, 'ramo-agent');
  const isolated = session.fromPath(profileDir);

  // An embedded view, not a second BrowserWindow: no title bar, no taskbar
  // entry, no focus fight with the user's own browser.
  const view = new BrowserView({
    webPreferences: {
      session: isolated,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  });
  const contents = view.webContents;
  // This view owns its navigation policy. The shell installs link handling on
  // app windows only; nothing global can redirect these navigations outward.
  let defaultLoaded = false;
  let parent = null;
  let viewMounted = false;
  let lastRequestedBounds = null;
  const boundsLog = [];

  // Hard safety boundaries. A page cannot open a new window, launch an
  // external app, ask for notifications, capture the screen or use devices.
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  isolated.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(!DENIED_PERMISSIONS.includes(permission));
  });
  isolated.setPermissionCheckHandler((_wc, permission) => !DENIED_PERMISSIONS.includes(permission));
  // Explicit http(s)/local-file allowlist for this webContents only.
  contents.on('will-navigate', (event, url) => {
    try { safeUrl(url); } catch { event.preventDefault(); }
  });
  contents.on('will-frame-navigate', (event, url) => {
    try { safeUrl(url); } catch { event.preventDefault(); }
  });
  contents.on('will-redirect', (event, url) => {
    try { safeUrl(url); } catch { event.preventDefault(); }
  });

  // One CDP session for the whole job; the actor never sees the protocol.
  let attached = false;
  let refs = new Map();
  let seq = 0;
  // The pane is a viewing/control surface. It never adds a model permission.
  let controlMode = 'agent';
  let paneVisible = false;
  let lastTool = '';
  // Takeover bookkeeping: the owner’s direct input (mouse/keys) lands in the same
  // webContents the agent drives. The agent is told about it once it resumes.
  let lastUserInputAt = 0;
  let lastAgentActionAt = 0;
  let pendingUserNote = '';
  const stateListeners = new Set();
  function cdp(method, params = {}) {
    if (!attached) fail('Browser debugger is not attached');
    return contents.debugger.sendCommand(method, params);
  }
  async function ensureAttached() {
    if (!attached) {
      await contents.debugger.attach('1.3');
      // Mark attached before the enable calls: cdp() itself guards on this.
      attached = true;
      await cdp('Page.enable');
      await cdp('DOM.enable');
      await cdp('Accessibility.enable');
    }
  }
  async function documentNode() {
    const { root: node } = await cdp('DOM.getDocument', { depth: -1 });
    return node;
  }
  async function nodeForRef(ref) {
    const target = refs.get(String(ref));
    if (target === undefined || target === null) fail('Unknown ref: ' + String(ref));
    // Backend-id targets are minted by buildRefs (index-based refs for
    // elements without ids) and address their node directly; CSS-selector
    // targets come from the reader extraction path.
    const backendParams = refTargetParams(target);
    if (backendParams) {
      try { await cdp('DOM.describeNode', backendParams); } catch { fail('Element no longer present: ' + String(ref)); }
      return backendParams;
    }
    const selector = target;
    const { nodeId } = await cdp('DOM.querySelector', { nodeId: (await documentNode()).nodeId, selector });
    if (!nodeId) fail('Element no longer present: ' + String(ref));
    return { nodeId };
  }
  // Snapshots are built by the module-level buildAxSnapshot.
  async function bodyText() {
    // Direct evaluation, not DOM.getDocument(depth:-1) + resolveNode: on
    // X-sized DOMs the full-tree fetch costs seconds per call and the
    // collector polls reads every round. innerText via evaluate is the
    // same string at a fraction of the cost.
    const { result } = await cdp('Runtime.evaluate', {
      expression: 'document.body ? document.body.innerText.slice(0,200000) : ""',
      returnByValue: true,
    });
    return String(result.value || '');
  }
  async function waitFor(condition, timeoutMs) {
    const deadline = Date.now() + Math.min(Number(timeoutMs) || 10000, 60000);
    const wanted = String(condition.text || '');
    while (Date.now() < deadline) {
      const url = contents.getURL();
      if (condition.url && url.includes(String(condition.url))) return { ok: true, url };
      if (!Object.keys(condition).length && !contents.isLoading()) return { ok: true, url };
      if (wanted) {
        // Cheap textContent probe instead of a full innerText fetch per poll.
        try {
          const { result } = await cdp('Runtime.evaluate', {
            expression: `document.body ? document.body.textContent.includes(${JSON.stringify(wanted)}) : false`,
            returnByValue: true,
          });
          if (result.value === true) return { ok: true, url };
        } catch { /* keep polling until the deadline */ }
      }
      await new Promise(r => setTimeout(r, 250));
    }
    return { ok: false, url: contents.getURL() };
  }

  /**
   * Internal untrusted-reader extraction. This is NOT an actor tool: the
   * service reaches it through the /reader route only. The page function runs
   * inside the isolated renderer and returns text plus DOM paths; no cloud
   * reader and no arbitrary-JS capability are involved.
   */
  async function extract(mode = 'content', options = {}) {
    await ensureAttached();
    const root = await documentNode();
    const { object } = await cdp('DOM.resolveNode', { nodeId: root.nodeId });
    const { result } = await cdp('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: `function () {
        const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','CANVAS','VIDEO','AUDIO','IFRAME','NAV','FOOTER','HEADER','FORM']);
        const hidden = (el) => {
          const s = getComputedStyle(el);
          return s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0 || el.getAttribute('aria-hidden') === 'true';
        };
        const cssPath = (el) => {
          const parts = [];
          let node = el;
          while (node && node.nodeType === 1 && parts.length < 12) {
            if (node.id) { parts.unshift('#' + node.id); break; }
            const tag = node.tagName.toLowerCase();
            const siblings = node.parentElement ? Array.from(node.parentElement.children).filter(x => x.tagName === node.tagName) : [];
            const index = siblings.indexOf(node) + 1;
            parts.unshift(tag + (siblings.length > 1 ? ':nth-of-type(' + index + ')' : ''));
            node = node.parentElement;
          }
          return parts.join(' > ');
        };
        const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const container = document.querySelector('article, main, [role="main"], .post-content, .entry-content, #content') || document.body;
        const units = [];
        if (container) {
          const tags = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,dd,dt,pre';
          container.querySelectorAll(tags).forEach((el) => {
            if (hidden(el) || el.closest('script,style,noscript,template')) return;
            let parent = el.parentElement;
            while (parent && parent !== container) {
              if (SKIP.has(parent.tagName) || hidden(parent)) return;
              parent = parent.parentElement;
            }
            const text = clean(el.innerText);
            if (text.length < 12) return;
            units.push({ kind: /^H[1-6]$/.test(el.tagName) ? 'heading' : 'text', text: text.slice(0, 4000), domPath: cssPath(el), selector: el.id ? '#' + el.id : '' });
          });
        }
        const controls = [];
        document.querySelectorAll('a[href],button,input,select,textarea,[role="button"],[role="link"],[role="textbox"]').forEach((el) => {
          if (hidden(el)) return;
          const fieldValue = el.tagName === 'INPUT' && el.type === 'password' ? '' : (el.value || '');
          const name = clean(el.getAttribute('aria-label') || el.innerText || fieldValue || el.getAttribute('placeholder') || '');
          if (!name) return;
          if (controls.length >= 1000) return;
          controls.push({ kind: 'control', role: clean(el.getAttribute('role') || el.tagName).toLowerCase(), text: name.slice(0, 300), domPath: cssPath(el), selector: el.id ? '#' + el.id : '' });
        });
        return { units, controls };
      }`,
      returnByValue: true,
    });
    const raw = result && result.value ? result.value : {};
    const limit = Math.max(1, Math.min(Number(options.maxUnits) || 200, 500));
    const units = sanitizeUnits(raw.units).slice(0, limit);
    const controls = sanitizeUnits(raw.controls).slice(0, limit);
    refs = new Map();
    controls.forEach((item, index) => {
      if (!item.selector) return;
      const ref = 'e' + (index + 1);
      item.ref = ref;
      refs.set(ref, item.selector);
      const nameKey = item.text.slice(0, 80);
      if (!refs.has(nameKey)) refs.set(nameKey, item.selector);
    });
    return {
      ok: true,
      mode: mode === 'controls' ? 'controls' : 'content',
      url: contents.getURL(),
      title: contents.getTitle(),
      capturedAt: new Date().toISOString(),
      units: mode === 'content' ? units : [],
      controls: mode === 'controls' ? controls : [],
    };
  }

  function paneState() {
    return {
      url: contents.getURL() || '',
      title: contents.getTitle() || '',
      loading: !!contents.isLoading(),
      visible: paneVisible,
      controlMode,
      lastTool,
      status: contents.isLoading() ? 'Opening page...' : (lastTool ? 'Last action: ' + lastTool : 'Watching the page'),
    };
  }
  function emitState() {
    const state = paneState();
    for (const listener of stateListeners) {
      try { listener(state); } catch { /* a listener must not break the host */ }
    }
  }
  for (const event of ['did-start-loading', 'did-finish-load', 'did-navigate', 'page-title-updated']) {
    contents.on(event, () => emitState());
  }
  // Persisted per-host zoom (e.g. Ctrl++ during an earlier takeover) reapplies
  // on navigation and makes pages render oversized/cropped in the pane.
  // The pane always presents at zoom 1, whatever the page stored before.
  contents.on('did-finish-load', () => { try { contents.setZoomFactor(1); } catch { /* best-effort */ } });
  // One browser, two users: any real input into the view (the owner clicking,
  // typing or scrolling himself) is recorded. It is not an agent action.
  contents.on('before-input-event', () => { lastUserInputAt = Date.now(); });
  function viewRect(bounds) {
    const value = bounds && typeof bounds === 'object' ? bounds : {};
    const size = (raw, fallback) => {
      const number = Number(raw);
      return Math.max(1, Math.round(Number.isFinite(number) && number > 0 ? number : fallback));
    };
    const rect = {
      x: Math.max(0, Math.round(Number(value.x) || 0)),
      y: Math.max(0, Math.round(Number(value.y) || 0)),
      width: size(value.width, 720),
      height: size(value.height, 560),
    };
    lastRequestedBounds = rect;
    boundsLog.push({ at: Date.now(), ...rect });
    if (boundsLog.length > 12) boundsLog.shift();
    return rect;
  }
  function mountView(parentWindow, rect) {
    if (!parentWindow || parentWindow.isDestroyed()) return;
    if (viewMounted && parent === parentWindow) {
      const current = view.getBounds();
      if (current.x === rect.x && current.y === rect.y && current.width === rect.width && current.height === rect.height) return;
      view.setBounds(rect);
      return;
    }
    if (viewMounted && parent && !parent.isDestroyed()) parent.removeBrowserView(view);
    parent = parentWindow;
    parent.addBrowserView(view);
    viewMounted = true;
    view.setBounds(rect);
  }
  function unmountView() {
    if (viewMounted && parent && !parent.isDestroyed()) parent.removeBrowserView(view);
    viewMounted = false;
  }
  function showPane(bounds, parentWindow, options = {}) {
    // A leftover per-host zoom (e.g. Ctrl++ while taking control earlier)
    // makes the page render oversized and center-cropped in the pane.
    // The pane always presents at zoom 1; the page's own layout then fits
    // the pane bounds exactly, like a normal browser tab surface.
    try { contents.setZoomFactor(1); } catch { /* best-effort */ }
    // First reveal loads the default page here in the host, before any caller's
    // subsequent navigate IPC. Doing this in the renderer would race with an
    // agent or harness navigate and could overwrite it with the default. Never
    // load it while a navigation is already in flight.
    if (!options.skipDefaultLoad && !defaultLoaded && !contents.isLoading() && (!contents.getURL() || contents.getURL() === 'about:blank')) {
      defaultLoaded = true;
      try { void contents.loadURL(DEFAULT_BROWSER_URL); } catch { /* next open can retry */ }
    }
    mountView(parentWindow, viewRect(bounds));
    paneVisible = true;
    emitState();
    return paneState();
  }
  function hidePane() {
    unmountView();
    paneVisible = false;
    emitState();
    return paneState();
  }
  function setPaneBounds(bounds) {
    if (!paneVisible || !bounds) return paneState();
    // The renderer sends visible:false when the pane's rectangle is scrolled
    // out of view. The native view cannot be clipped by the scrolling DOM, so
    // it hides instead of being pinned to the top of the screen.
    if (bounds.visible === false) { unmountView(); return paneState(); }
    if (parent && !parent.isDestroyed()) mountView(parent, viewRect(bounds));
    return paneState();
  }
  function setControlMode(mode) {
    controlMode = mode === 'user' ? 'user' : 'agent';
    if (controlMode === 'user' && viewMounted) {
      try { contents.focus(); } catch { /* focus is best-effort */ }
    }
    if (controlMode === 'agent' && lastUserInputAt > lastAgentActionAt) {
      // the owner touched the page while he had control: old refs may be stale and
      // the agent gets one explicit note on its next tool result.
      refs = new Map();
      pendingUserNote = 'the owner used the browser while he had control; the page may have changed. Take a fresh snapshot before relying on earlier refs.';
    }
    emitState();
    return paneState();
  }
  function onState(listener) {
    if (typeof listener === 'function') stateListeners.add(listener);
    return () => stateListeners.delete(listener);
  }

  async function runToolInner(tool, args = {}) {
    if (!TOOLS.includes(String(tool))) fail('Unsupported browser operation: ' + String(tool));
    lastTool = String(tool);
    // Taking control pauses the agent. This is a UI control gate, not a new
    // permission: step-3 hard boundaries still apply to every action.
    if (controlMode === 'user' && ['navigate', 'click', 'type'].includes(String(tool))) {
      fail('The user has control of the browser; resume before the agent can act');
    }
    // The debugger target only exists once a document is loaded. Attaching on
    // about:blank makes CDP enable commands hang on this Electron build.
    if (tool === 'navigate') {
      const url = safeUrl(normalizeNavigateUrl(args.url));
      refs = new Map();
      await contents.loadURL(url);
      // Report the FINAL url (after redirects), not the requested one, so
      // the capability layer's domain policy sees where the page landed.
      return { ok: true, url: contents.getURL() };
    }
    await ensureAttached();
    if (tool === 'snapshot') {
      const response = await cdp('Accessibility.getFullAXTree');
      // Chromium variants return either {tree:{nodes}} or {nodes} directly.
      const tree = response.tree || { nodes: response.nodes || [] };
      const snap = buildAxSnapshot(tree, Number(args.limit) || 400);
      refs = snap.refs;
      return { ok: true, url: contents.getURL(), title: contents.getTitle(), outline: snap.outline };
    }
    if (tool === 'read') {
      return { ok: true, url: contents.getURL(), title: contents.getTitle(), text: await bodyText() };
    }
    // Read-only link harvest for the feed collector: status URLs live in
    // hrefs, which innerText/snapshot never carry. Runtime.evaluate on the
    // page context — no full-DOM fetch, cheap enough to poll.
    if (tool === 'links') {
      const { result } = await cdp('Runtime.evaluate', {
        expression: '[...document.querySelectorAll(\'a[href*="/status/"]\')].slice(0,1000).map(a=>({href:a.href,text:String(a.textContent||a.getAttribute("aria-label")||"").replace(/\\s+/g," ").trim().slice(0,300),articleText:String(a.closest(\'article\')?.innerText||"").replace(/\\s+/g," ").trim().slice(0,600)}))',
        returnByValue: true,
      });
      return { ok: true, url: contents.getURL(), links: Array.isArray(result.value) ? result.value : [] };
    }
    if (tool === 'scroll') {
      const dy = Math.round(Number(args.dy) || 0);
      // Real wheel events, not scrollBy: X's virtualized timeline loads on
      // wheel interaction (the owner scrolling manually rendered posts live
      // while scripted scrollBy produced none). Fall back to scrollBy on
      // the window + primary column if the wheel dispatch fails.
      try {
        const bounds = view.getBounds();
        await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(bounds.width / 2), y: Math.round(bounds.height / 2), deltaX: 0, deltaY: dy });
      } catch { /* fall through to scrollBy */ }
      const { result } = await cdp('Runtime.evaluate', {
        expression: `(() => { const col = document.querySelector('[data-testid="primaryColumn"]'); if (col) col.scrollBy(0, ${dy}); window.scrollBy(0, ${dy}); return window.scrollY; })()`,
        returnByValue: true,
      });
      return { ok: true, url: contents.getURL(), y: result.value };
    }
    if (tool === 'click') {
      const nodeParams = await nodeForRef(args.ref);
      const beforeUrl = contents.getURL();
      await cdp('DOM.scrollIntoViewIfNeeded', nodeParams);
      const { object } = await cdp('DOM.resolveNode', nodeParams);
      await cdp('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function(){this.click();}' });
      const afterUrl = contents.getURL();
      if (afterUrl !== beforeUrl) refs = new Map();
      return { ok: true, ref: String(args.ref), url: afterUrl };
    }
    if (tool === 'type') {
      const nodeParams = await nodeForRef(args.ref);
      await cdp('DOM.focus', nodeParams);
      await cdp('Input.insertText', { text: String(args.text ?? '').slice(0, 100000) });
      return { ok: true, ref: String(args.ref), chars: String(args.text ?? '').length, url: contents.getURL() };
    }
    if (tool === 'screenshot') {
      const shot = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!args.fullPage });
      return { ok: true, mimeType: 'image/png', data: shot.data };
    }
    if (tool === 'wait') {
      const result = await waitFor(args.condition || {}, args.timeoutMs);
      return { ok: result.ok, url: result.url };
    }
    fail('Unreachable browser operation');
  }
  async function runTool(tool, args = {}) {
    lastAgentActionAt = Date.now();
    try {
      const result = await runToolInner(tool, args);
      // The one note after a takeover rides on the first result the agent sees.
      if (pendingUserNote && result && typeof result === 'object') { result.userNote = pendingUserNote; pendingUserNote = ''; }
      return result;
    } finally { emitState(); }
  }

  function metrics() {
    const pid = contents.getOSProcessId && contents.getOSProcessId();
    let workingSetMb = null;
    if (pid && process.platform === 'win32') {
      try {
        const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command',
          `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).WorkingSet64`], { encoding: 'utf8', timeout: 15000 }).trim();
        const bytes = Number(raw);
        if (Number.isFinite(bytes) && bytes > 0) workingSetMb = Math.round((bytes / 1048576) * 10) / 10;
      } catch { /* metrics are best-effort, never a failure of the turn */ }
    }
    return {
      rendererPid: pid || null,
      rendererWorkingSetMb: workingSetMb,
      sessionDir: profileDir,
      // Bounds diagnostics for the tab layout review. DIPs, not device pixels.
      requestedBounds: lastRequestedBounds,
      boundsLog: boundsLog.slice(),
      paneBounds: view.getBounds(),
      parentBounds: parent && !parent.isDestroyed() ? parent.getBounds() : null,
      parentContentBounds: parent && !parent.isDestroyed() ? parent.getContentBounds() : null,
    };
  }

  async function close() {
    try { if (attached) await contents.debugger.detach(); } catch { /* already gone */ }
    attached = false;
    unmountView();
  }

  return Object.freeze({
    tools: TOOLS,
    profileDir,
    runTool,
    paneState,
    showPane,
    hidePane,
    setPaneBounds,
    setControlMode,
    onState,
    // Internal only: the actor never receives this method.
    internal: Object.freeze({ extract }),
    metrics,
    close,
    isDestroyed: () => !contents || contents.isDestroyed(),
    view,
  });
}

module.exports = { createBrowserHost, TOOLS, DENIED_PERMISSIONS, safeUrl, normalizeNavigateUrl, sanitizeUnits, backendIdForAxNode, refTargetParams, buildAxSnapshot };
