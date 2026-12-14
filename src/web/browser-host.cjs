'use strict';
/**
 * Ramo Web browser host — the server-side binding of the same seven
 * browser_* operations the desktop binds to its Electron BrowserView
 * (runtime/browser-host.cjs). The worker, kernel and capability
 * definitions are shared; only this host differs, because the web server
 * is plain Node with no Electron window to embed a view in. Behaviour
 * mirrors the desktop host: same URL policy, same reader extraction and
 * sanitisation, same ref model (only id-bearing controls are actionable),
 * no eval capability, popups denied.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BRAVE_ENDPOINT = 'http://127.0.0.1:49321';

function windowsBrave() {
  const candidates = [process.env.RAMO_BRAVE_EXE, ...[process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter(Boolean).map(root => path.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'))];
  const exe = candidates.find(file => file && fs.existsSync(file));
  if (!exe) throw Error('Brave was not found. Set RAMO_BRAVE_EXE to its installed executable.');
  return exe;
}

async function connectBrave(chromium) {
  const probe = async () => {
    try {
      const response = await fetch(BRAVE_ENDPOINT + '/json/version', {signal:AbortSignal.timeout(500)});
      const ws = new URL((await response.json()).webSocketDebuggerUrl);
      return response.ok && ws.protocol === 'ws:' && ws.hostname === '127.0.0.1' && ws.port === '49321';
    } catch { return false; }
  };
  if (!(await probe())) {
    const child = spawn(windowsBrave(), [
      '--profile-directory=Default', '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=49321', '--start-minimized', '--disable-background-mode', '--no-first-run', '--no-startup-window',
    ], {detached:true,windowsHide:true,stdio:'ignore'});
    let launchError;
    child.on('error', error => { launchError = error; });
    child.unref();
    const end = Date.now()+9000;
    while (!(await probe())) {
      if (launchError) throw launchError;
      if (Date.now() >= end) throw Error('Could not connect to Brave. If Brave was opened separately, quit Brave and retry Open browser in Ramo.');
      await new Promise(resolve => setTimeout(resolve,250));
    }
  }
  return chromium.connectOverCDP(BRAVE_ENDPOINT,{noDefaults:true,timeout:6000});
}

const { safeUrl, sanitizeUnits } = require('../runtime/browser-host.cjs');

const TOOLS = Object.freeze(['navigate', 'snapshot', 'click', 'type', 'read', 'screenshot', 'wait', 'links', 'scroll']);
const REF_ROLES = new Set(['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'tab', 'heading']);

/** Page-side reader extraction. Self-contained: Playwright serialises it. */
function extractPage() {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'NAV', 'FOOTER', 'HEADER', 'FORM']);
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
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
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
      if (units.length >= 500) return;
      units.push({ kind: /^H[1-6]$/.test(el.tagName) ? 'heading' : 'text', text: text.slice(0, 4000), domPath: cssPath(el), selector: el.id ? '#' + el.id : '' });
    });
  }
  const controls = [];
  document.querySelectorAll('a[href],button,input,select,textarea,[role="button"],[role="link"],[role="textbox"]').forEach((el) => {
    if (hidden(el)) return;
    // Never use a password field's VALUE as its name: it would leak the
    // typed password into the snapshot/reader output sent to the model.
    const fieldValue = el.tagName === 'INPUT' && el.type === 'password' ? '' : (el.value || '');
    const name = clean(el.getAttribute('aria-label') || el.innerText || fieldValue || el.getAttribute('placeholder') || '');
    if (!name) return;
    if (controls.length >= 1000) return;
    controls.push({ kind: 'control', role: clean(el.getAttribute('role') || el.tagName).toLowerCase(), text: name.slice(0, 300), domPath: cssPath(el), selector: el.id ? '#' + el.id : '' });
  });
  return { units, controls };
}

/** Page-side snapshot candidate collection. Self-contained. */
function snapshotPage() {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const hidden = (el) => {
    const s = getComputedStyle(el);
    return s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0 || el.getAttribute('aria-hidden') === 'true' || !(el.getClientRects().length);
  };
  const roleOf = (el) => {
    const explicit = clean(el.getAttribute('role') || '').toLowerCase();
    if (explicit) return explicit;
    if (el.tagName === 'A') return 'link';
    if (el.tagName === 'BUTTON') return 'button';
    if (el.tagName === 'SELECT') return 'combobox';
    if (el.tagName === 'TEXTAREA') return 'textbox';
    if (/^H[1-6]$/.test(el.tagName)) return 'heading';
    if (el.tagName === 'INPUT') return { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button' }[el.type] || 'textbox';
    return el.tagName.toLowerCase();
  };
  const cssPath = (el) => {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 12) {
      if (node.id) { parts.unshift('#' + node.id); break; }
      const tag = node.tagName.toLowerCase();
      const siblings = node.parentElement ? Array.from(node.parentElement.children).filter((x) => x.tagName === node.tagName) : [];
      const index = siblings.indexOf(node) + 1;
      parts.unshift(tag + (siblings.length > 1 ? `:nth-of-type(${index})` : ''));
      node = node.parentElement;
    }
    return parts.join(' > ');
  };
  const out = [];
  document.querySelectorAll('a[href],button,input,select,textarea,h1,h2,h3,h4,h5,h6,[role="button"],[role="link"],[role="textbox"],[role="combobox"],[role="checkbox"],[role="radio"],[role="tab"]').forEach((el) => {
    if (hidden(el)) return;
    const fieldValue = el.tagName === 'INPUT' && el.type === 'password' ? '' : (el.value || '');
    const name = clean(el.getAttribute('aria-label') || el.innerText || fieldValue || el.getAttribute('placeholder') || '');
    if (!name) return;
    if (out.length >= 1000) return;
    out.push({ role: roleOf(el), name: name.slice(0, 200), id: el.id || '', path: cssPath(el) });
  });
  return out;
}

function createWebBrowserHost({ profileDir, useBrave = false }) {
  if (!profileDir) throw new Error('A profile directory is required for the web browser host');
  let context = null;
  let connection = null;
  const ownedPages = new Set();
  let launching = null;
  let page = null;
  const tabs=new Map();
  let target='main',held=false,release;
  function control(value){
    held=value;
    if(!held){release?.();release=null;refs.clear()}
  }
  function select(key){
    if(key===target)return;
    if(held)throw Error('Return control before switching browser tasks.');
    if(page&&!page.isClosed())tabs.set(target,page);
    target=key;page=tabs.get(key)||null;refs.clear();
  }
  let refs = new Map();
  let queue = Promise.resolve();

  // Streaming must never launch a browser by itself: the frame loop polls
  // this every 350ms, and ensurePage() would relaunch headed Chrome within
  // a second of the owner closing its window, forever. Launching stays with
  // explicit navigate/runTool calls only.
  function peekPage() {
    return page && !page.isClosed() ? page : null;
  }
  async function ensurePage() {
    if (peekPage()) return page;
    if (launching) return launching;
    launching = (async () => {
      const { chromium } = require('playwright');
      if (useBrave) {
        if (!connection?.isConnected()) {
          const attached = connection = await connectBrave(chromium);
          context = attached.contexts()[0];
          attached.once('disconnected', () => {
            if (connection !== attached) return;
            connection=null; context=null; page=null;
            tabs.clear(); ownedPages.clear(); control(false);
          });
        }
        if (!context) throw Error('Brave has no open profile.');
        const created = await context.newPage();
        try {
          if (!(await created.evaluate(() => navigator.brave?.isBrave?.()))) throw Error('The browser endpoint is not Brave.');
          await created.setViewportSize({width:1280,height:800});
          ownedPages.add(created);
          created.once('close',()=>ownedPages.delete(created));
          return page = created;
        } catch (error) {
          await created.close().catch(()=>{});
          throw error;
        }
      }
      if (context) return page=await context.newPage();
      fs.mkdirSync(profileDir,{recursive:true});
      const opened = context = await chromium.launchPersistentContext(profileDir, {
        headless:false,args:['--start-minimized','--hide-crash-restore-bubble'],
        ...(!fs.existsSync(chromium.executablePath())?{channel:'msedge'}:{}),
        viewport:{width:1280,height:800},
      });
      opened.once('close',()=>{
        if(context===opened){context=null;page=null;tabs.clear();control(false)}
      });
      return page=context.pages()[0]||await context.newPage();
    })().finally(()=>{launching=null});
    return launching;
  }

  /** Configured domain policy (mirrors the capability layer): env allowlist + social account. */
  function domainPolicyViolated(url) {
    const configured = String(process.env.RAMO_BROWSER_DOMAIN_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean);
    const account = String(process.env.RAMO_BROWSER_SOCIAL_ACCOUNT || '');
    if (!configured.length && !account) return false;
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch { return true; }
    const inList = (list) => list.some((entry) => {
      const value = String(entry).toLowerCase().replace(/^\./, '');
      return host === value || host.endsWith('.' + value);
    });
    if (configured.length && !inList(configured)) return true;
    if (account) {
      const social = { x: ['x.com', 'twitter.com'], reddit: ['reddit.com'], youtube: ['youtube.com'], fandom: ['fandom.com'] };
      const list = social[account];
      if (!list || !inList(list)) return true;
    }
    return false;
  }

  async function bodyText() {
    const current = await ensurePage();
    return current.evaluate(() => (document.body ? document.body.innerText.slice(0, 200000) : ''));
  }

  async function locatorForRef(ref) {
    const selector = refs.get(String(ref));
    if (!selector) throw new Error('Unknown ref: ' + String(ref));
    const current = await ensurePage();
    const locator = current.locator(selector).first();
    if (!(await locator.count())) throw new Error('Element no longer present: ' + String(ref));
    return locator;
  }

  async function waitFor(condition, timeoutMs) {
    const current = await ensurePage();
    const deadline = Date.now() + Math.min(Number(timeoutMs) || 10000, 60000);
    while (Date.now() < deadline) {
      const url = current.url();
      if (String(condition.text || '') || condition.url) {
        const text = await bodyText().catch(() => '');
        if (String(condition.text || '') && text.includes(String(condition.text))) return { ok: true, url };
        if (condition.url && url.includes(String(condition.url))) return { ok: true, url };
      } else {
        const ready = await current.evaluate(() => document.readyState === 'complete').catch(() => false);
        if (ready) return { ok: true, url };
      }
      await new Promise(r => setTimeout(r, 250));
    }
    return { ok: false, url: current.url() };
  }

  async function runToolInner(tool, args = {}) {
    if (!TOOLS.includes(String(tool))) throw new Error('Unsupported browser operation: ' + String(tool));
    const current = await ensurePage();
    if (tool === 'navigate') {
      const url = safeUrl(args.url);
      refs = new Map();
      const response=await current.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (domainPolicyViolated(current.url())) {
        try { await current.goto('about:blank'); } catch { /* already navigating away */ }
        throw new Error('Navigation redirected outside the configured browser domains; blocked');
      }
      return { ok: true, url: current.url(),httpStatus:response?.status()??null };
    }
    if (tool === 'snapshot') {
      const candidates = await current.evaluate(snapshotPage);
      refs = new Map();
      let index = 0;
      const lines = [];
      for (const item of candidates) {
        let ref = null;
        if (REF_ROLES.has(item.role)) {
          // Index-based refs for every control (path selector when the
          // element has no id) — id-only refs made X's like/follow buttons
          // unclickable, the same limitation the desktop host just dropped.
          const selector = item.id ? '#' + item.id.replace(/[^A-Za-z0-9_-]/g, ch => '\\' + ch) : item.path;
          if (selector) {
            ref = 'e' + (++index);
            refs.set(ref, selector);
            // Name-keyed refs: first control wins, later duplicates must not
            // silently repoint the name at a different element.
            const nameKey = item.name ? item.name.slice(0, 80) : '';
            if (nameKey && !refs.has(nameKey)) refs.set(nameKey, selector);
          }
        }
        if (lines.length >= (Number(args.limit) || 400)) break;
        lines.push(`${item.role}: ${item.name}${ref ? ' [' + ref + ']' : ''}`);
      }
      return { ok: true, url: current.url(), title: await current.title(), outline: lines.join('\n') || '(no accessible controls found)' };
    }
    if (tool === 'read') {
      return { ok: true, url: current.url(), title: await current.title(), text: await bodyText() };
    }
    // Read-only link harvest for the feed collector (hrefs carry status ids).
    if (tool === 'links') {
      const links = await current.evaluate(() => [...document.querySelectorAll('a[href*="/status/"]')].slice(0, 1000).map((a) => ({ href: a.href, text: String(a.textContent || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 300), articleText: String(a.closest('article')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 600) })));
      return { ok: true, url: current.url(), links };
    }
    if (tool === 'scroll') {
      const dy = Math.round(Number(args.dy) || 0);
      // Real wheel events (see desktop host): scripted scrollBy alone did
      // not make X's virtualized timeline render posts in live tests.
      const size = await current.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
      await current.mouse.move(Math.round(size.w / 2), Math.round(size.h / 2));
      await current.mouse.wheel(0, dy);
      const y = await current.evaluate((amount) => { const col = document.querySelector('[data-testid="primaryColumn"]'); if (col) col.scrollBy(0, amount); window.scrollBy(0, amount); return window.scrollY; }, dy);
      return { ok: true, url: current.url(), y };
    }
    if (tool === 'click') {
      const locator = await locatorForRef(args.ref);
      const beforeUrl = current.url();
      await locator.scrollIntoViewIfNeeded();
      await locator.click();
      const afterUrl = current.url();
      if (afterUrl !== beforeUrl) {
        // Navigation invalidates every ref minted for the old page.
        refs = new Map();
        if (domainPolicyViolated(afterUrl)) {
          try { await current.goto('about:blank'); } catch { /* already navigating away */ }
          throw new Error('Click navigated outside the configured browser domains; blocked');
        }
      }
      return { ok: true, ref: String(args.ref), url: afterUrl };
    }
    if (tool === 'type') {
      const locator = await locatorForRef(args.ref);
      await locator.focus();
      await current.keyboard.insertText(String(args.text ?? '').slice(0, 100000));
      return { ok: true, ref: String(args.ref), chars: String(args.text ?? '').length };
    }
    if (tool === 'screenshot') {
      const shot = await current.screenshot({ fullPage: !!args.fullPage });
      return { ok: true, mimeType: 'image/png', data: shot.toString('base64') };
    }
    if (tool === 'wait') {
      const result = await waitFor(args.condition || {}, args.timeoutMs);
      return { ok: result.ok, url: result.url };
    }
    throw new Error('Unreachable browser operation');
  }

  function runTool(tool, args = {}) {
    const run = queue.then(async()=>{
      if(held){await new Promise(resolve=>release=resolve);return {ok:false,error:'Control returned. Read a fresh snapshot before continuing.'}}
      return runToolInner(tool,args);
    });
    queue = run.catch(() => {});
    return run;
  }

  async function extractInner(mode = 'content', options = {}) {
    const current = await ensurePage();
    const raw = await current.evaluate(extractPage);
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
      url: current.url(),
      title: await current.title(),
      capturedAt: new Date().toISOString(),
      units: mode === 'content' ? units : [],
      controls: mode === 'controls' ? controls : [],
    };
  }

  // Same serial queue as runTool: extraction must not race a queued
  // navigate/click and overwrite refs mid-operation.
  function extract(mode = 'content', options = {}) {
    const run = queue.then(() => extractInner(mode, options));
    queue = run.catch(() => {});
    return run;
  }

  function readXThread(rawUrl) {
    const run = queue.then(async () => {
      if (held) throw Error('Return control of the Brave browser before Feed reads X.');
      const url = new URL(rawUrl);
      const id = /^\/[^/]+\/status\/(\d+)/.exec(url.pathname)?.[1];
      if (url.protocol !== 'https:' || !['x.com','twitter.com'].includes(url.hostname) || !id) {
        throw Error('Feed expected a valid X post link.');
      }
      const current = await ensurePage();
      await current.goto(url.href,{waitUntil:'domcontentloaded',timeout:30000});
      // Edited posts link their timestamp to /status/<id>/history.
      // Require the ID boundary so quoted and unrelated articles cannot take its place.
      const postPath = '/status/'+id;
      const timestamp = current.locator([
        'a[href$="'+postPath+'"] time',
        'a[href*="'+postPath+'/"] time',
        'a[href*="'+postPath+'?"] time',
      ].join(','));
      const article = current.locator('article[data-testid="tweet"]').filter({has:timestamp}).first();
      try { await article.waitFor({timeout:12000}); }
      catch {
        const main = await current.locator('main').first().innerText({timeout:1500}).catch(()=>'');
        const unavailable = /this post (?:is unavailable|was deleted)|this (?:post|page) doesn.t exist/i.test(main);
        return {status:unavailable?'unavailable':'error',error:unavailable
          ? 'X says this post is unavailable.'
          : 'X did not render the requested post in Brave.'};
      }
      const data = await article.evaluate(node => {
        const text = [...node.querySelectorAll('[data-testid="tweetText"]')].map(el=>el.innerText).filter(Boolean);
        const links = [...node.querySelectorAll('[data-testid="tweetText"] a[href]')].flatMap(el => {
          const expanded = el.getAttribute('title');
          const url = /^https?:\/\//i.test(expanded||'') ? expanded : el.href;
          return /^https?:\/\//i.test(url) && !/^https?:\/\/([^/]+\.)?(?:x|twitter)\.com\//i.test(url) ? [url] : [];
        });
        const media_photos = [...node.querySelectorAll('[data-testid="tweetPhoto"] img')].map(el=>({url:el.currentSrc||el.src,alt:el.alt}));
        const media_videos = [...node.querySelectorAll('video')].flatMap(el=>/^https:\/\//.test(el.currentSrc) ? [{url:el.currentSrc}] : []);
        const hasMedia = media_photos.some(photo=>/^https?:\/\//.test(photo.url)) || media_videos.length;
        const media = !text.length && hasMedia ? ['This X post contains media and has no written caption.']
          : [];
        const descriptions = !text.length ? [...new Set(media_photos.map(photo=>photo.alt?.trim()).filter(
          alt=>alt && !/^(image|photo|alt)$/i.test(alt),
        ))].slice(0,4) : [];
        return {text:[...text,...media,...descriptions,...new Set(links)].join('\n\n').slice(0,16000),media_photos,media_videos};
      });
      if (!data.text) return {status:'empty',error:'The signed-in X page contained no readable post text.'};
      return {status:'ok',text:data.text,posts:[data]};
    });
    queue = run.catch(()=>{});
    return run;
  }

  async function close() {
    if (useBrave) {
      await Promise.allSettled([...ownedPages].map(tab=>tab.close()));
      await connection?.close().catch(()=>{});
    } else {
      await context?.close().catch(()=>{});
    }
    context = null;
    page = null;
  }

  return Object.freeze({
    tools: TOOLS,ensurePage,peekPage,select,control,
    state:()=>({url:page?.url()||'',controlMode:held?'user':'agent',target,visible:true,browserName:useBrave?'Brave':undefined}),
    profileDir,
    runTool,
    internal: Object.freeze({ extract, readXThread }),
    close,
  });
}

module.exports = { createWebBrowserHost, TOOLS };
