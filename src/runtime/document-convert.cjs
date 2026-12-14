'use strict';
/**
 * Local document-to-Markdown conversion for Ramo. Node side of the Python
 * ramo-markitdown-worker.py process. No cloud calls, API keys or LLMs.
 * OCRia-nano-1.5 is installed on first OCR use and runs on CPU through LiteParse.
 *
 * Used by two paths:
 *  - web results: an unsupported fetched type (PDF/DOCX/...) is downloaded to
 *    a temp file and converted; the model sees Markdown, never raw bytes.
 *  - chat attachments: a selected file is converted before it becomes context.
 *
 * The OCR fallback only calls an Ollama already listening on loopback; it never
 * starts a server, and the worker unloads the vision model after use.
 */
const dns = require('node:dns');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CONVERTIBLE_EXT = new Set([
  '.pdf', '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt',
  '.csv', '.zip', '.epub', '.msg', '.rtf', '.odt', '.ods', '.odp',
  '.wav', '.mp3', '.m4a',
]);
const CONVERTIBLE_MIME = /^(?:application\/(?:pdf|vnd\.openxmlformats-|msword|vnd\.ms-|zip|epub\+zip|vnd\.oasis\.|vnd\.ms-outlook)|audio\/(?:wav|mpeg|mp4))/i;
const MAX_BYTES = 40 * 1024 * 1024;
const DEFAULT_PYTHON = '';

function safeName(name) {
  return String(name || 'document').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120) || 'document';
}
function extOf(name, url) {
  let value = String(name || '');
  if (!value && url) { try { value = new URL(url).pathname; } catch (_) { value = ''; } }
  const match = value.toLowerCase().match(/\.[a-z0-9]+$/);
  return match ? match[0] : '';
}
function isConvertibleDocument({ url = '', name = '', contentType = '' } = {}) {
  const ext = extOf(name, url);
  if (ext && CONVERTIBLE_EXT.has(ext)) return true;
  return CONVERTIBLE_MIME.test(String(contentType || ''));
}
function pythonPath(dataDir) {
  if (process.env.RAMO_MARKITDOWN_PYTHON) return process.env.RAMO_MARKITDOWN_PYTHON;
  const local = path.join(String(dataDir || ''), 'documents-venv', process.platform === 'win32'
    ? 'Scripts/python.exe' : 'bin/python');
  if (fs.existsSync(local)) return local;
  return DEFAULT_PYTHON;
}
function workerPath() {
  const candidates = [
    // Packaged app: worker sits in app/, converter in app/work/.
    path.join(__dirname, '..', 'ramo-markitdown-worker.py'),
    // Source tree: converter in src/runtime/, worker in src/native/.
    path.join(__dirname, '..', 'native', 'ramo-markitdown-worker.py'),
    path.join(__dirname, 'ramo-markitdown-worker.py'),
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || candidates[0];
}
function contentTypeLooksSupported(contentType) {
  return /^text\//i.test(String(contentType || '')) || /^application\/json/i.test(String(contentType || ''));
}

/** True for loopback/private/link-local/reserved hosts and address literals. */
function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]); const b = Number(ipv4[2]);
    return a === 10 || a === 127 || a === 0
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
      || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.includes(':')) {
    const first = host.split(':')[0];
    return first === 'fe80' || first === 'fc' || first === 'fd' || first === '::';
  }
  return false;
}

/**
 * Refuse private/local targets (including after DNS resolution) so a public
 * URL cannot bounce the fetcher into loopback/LAN/metadata services.
 * RAMO_DOCUMENT_ALLOW_PRIVATE_URLS=1 is the explicit opt-in for LAN docs.
 */
async function assertPublicHost(target) {
  if (process.env.RAMO_DOCUMENT_ALLOW_PRIVATE_URLS === '1') return;
  const refusal = () => Error('Refusing to fetch a document from a private or local address');
  if (isPrivateHost(target.hostname)) throw refusal();
  try {
    const lookup = dns.promises.lookup(target.hostname, { all: true });
    lookup.catch(() => {}); // a losing race must not surface later
    const records = await Promise.race([
      lookup,
      new Promise((resolve) => setTimeout(() => resolve([]), 1500)),
    ]);
    for (const record of records) if (isPrivateHost(record.address)) throw refusal();
  } catch (error) {
    if (String(error?.message || '').startsWith('Refusing')) throw error;
    // DNS failure here surfaces at fetch time; do not block on it twice.
  }
}

/** Create a converter. spawnProcess and fetchImpl are injectable for tests. */
function createConverter({ spawnProcess = spawn, fetchImpl = globalThis.fetch, dataDir = '', setupRuntime } = {}) {
  const prepare = setupRuntime || (async (dir, ocr) => {
    if (process.env.RAMO_MARKITDOWN_PYTHON) return;
    for (const candidate of [path.join(__dirname, '..', 'ramo-document-runtime.js'), path.join(__dirname, '..', 'native', 'ramo-document-runtime.js')]) {
      if (fs.existsSync(candidate)) return require(candidate).ensureDocumentRuntime(dir, { ocr });
    }
    throw Error('The app-managed document runtime is missing. Reinstall Ramo.');
  });
  const tempFiles = new Set();
  const cleanup = () => {
    for (const file of tempFiles) {
      try { fs.unlinkSync(file); } catch (_) {}
      try { fs.rmdirSync(path.dirname(file)); } catch (_) {}
    }
    tempFiles.clear();
  };
  // Per-conversion mkdtemp dir + exclusive create: no predictable names,
  // no truncation-following writes, no same-millisecond collisions.
  const writeTempDocument = (name, bytes) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-md-'));
    const file = path.join(dir, safeName(name));
    fs.writeFileSync(file, bytes, { flag: 'wx' });
    tempFiles.add(file);
    return { dir, file };
  };
  const removeTempDocument = ({ dir, file }) => {
    try { fs.unlinkSync(file); } catch (_) {}
    try { fs.rmdirSync(dir); } catch (_) {}
    tempFiles.delete(file);
  };
  const runWorker = async (file, name, ocr) => {
    await prepare(dataDir, ocr);
    return new Promise((resolve, reject) => {
    const python = pythonPath(dataDir);
    if (!python || !fs.existsSync(python)) return reject(Error('MarkItDown Python environment is not installed. Set RAMO_MARKITDOWN_PYTHON to a Python with markitdown installed.'));
    const args = ['-u', workerPath(), '--file', file, '--name', safeName(name)];
    if (ocr) args.push('--ocr');
    const child = spawnProcess(python, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', done = false, outBytes = 0;
    const finish = (fn, value) => { if (done) return; done = true; fn(value); };
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} finish(reject, Error('MarkItDown conversion timed out')); }, 300000);
    child.stdout?.on('data', chunk => {
      outBytes += chunk.length;
      if (outBytes > 64 * 1024 * 1024) {
        try { child.kill(); } catch (_) {}
        finish(reject, Error('MarkItDown conversion output exceeded the size limit'));
        return;
      }
      out += chunk.toString();
    });
    child.stderr?.on('data', chunk => {
      err += chunk.toString();
      if (err.length > 131072) err = err.slice(-65536);
    });
    child.on('error', error => { clearTimeout(timer); finish(reject, error); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const lines = out.split(/\r?\n/).filter(Boolean);
        const packet = JSON.parse(lines.at(-1) || '{}');
        if (!packet.ok && !packet.markdown) throw Error(packet.error || err.slice(-400) || 'conversion failed');
        finish(resolve, packet);
      } catch (error) { finish(reject, Error(error.message)); }
    });
  });
  };
  const convertFile = async ({ file, name, ocr = false }) => {
    const result = await runWorker(file, name, ocr);
    // OCR fallback on a second pass when core returned almost no text.
    if (!ocr && result.chars < 200 && process.env.RAMO_MARKITDOWN_OCR !== '0') {
      const retried = await runWorker(file, name, true);
      return { ...retried, core_chars: result.chars };
    }
    return result;
  };
  const convert = async (input = {}) => {
    const ocr = !!input.ocr;
    if (input.data) {
      const bytes = Buffer.from(String(input.data), 'base64');
      if (!bytes.length) throw Error('Document is empty');
      if (bytes.length > MAX_BYTES) throw Error('Document exceeds the 40 MB local conversion limit');
      const name = safeName(input.name);
      const temp = writeTempDocument(name, bytes);
      try { return await convertFile({ file: temp.file, name, ocr }); } finally { removeTempDocument(temp); }
    }
    if (input.file) {
      if (!fs.existsSync(input.file)) throw Error('Document not found');
      return convertFile({ file: input.file, name: input.name || path.basename(input.file), ocr });
    }
    if (input.url) {
      let url;
      try { url = new URL(input.url); } catch (_) { throw Error('Invalid document URL'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw Error('Only http(s) document URLs are supported');
      // Bounded download: caller signal (or a 60s deadline) plus manual
      // redirect handling so every hop is re-validated against the
      // private-address policy, and the body streams under a hard cap.
      const controller = new AbortController();
      const downloadTimer = setTimeout(() => controller.abort(new Error('Document download timed out')), 60000);
      const forwardAbort = () => controller.abort(input.signal?.reason);
      if (input.signal?.aborted) forwardAbort();
      else input.signal?.addEventListener('abort', forwardAbort, { once: true });
      try {
        let current = url;
        let response;
        for (let hop = 0; hop <= 5; hop++) {
          await assertPublicHost(current);
          response = await fetchImpl(current.href, { redirect: 'manual', signal: controller.signal });
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          const location = response.headers?.get?.('location');
          if (!location) break;
          current = new URL(location, current);
          if (!['http:', 'https:'].includes(current.protocol)) throw Error('Only http(s) document URLs are supported');
          if (hop === 5) throw Error('Document download redirected too many times');
        }
        if (!response.ok) throw Error('Download failed: HTTP ' + response.status);
        const contentType = response.headers?.get?.('content-type') || '';
        const name = input.name || path.basename(current.pathname) || 'document';
        if (!isConvertibleDocument({ name, contentType }) && !contentTypeLooksSupported(contentType) && !ocr) {
          throw Error('Unsupported document type: ' + (contentType || extOf(name)));
        }
        if (Number(response.headers?.get?.('content-length') || 0) > MAX_BYTES) {
          throw Error('Downloaded document exceeds the 40 MB local conversion limit');
        }
        let bytes;
        if (response.body?.getReader) {
          const reader = response.body.getReader();
          const chunks = [];
          let total = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > MAX_BYTES) {
              try { await reader.cancel(); } catch (_) {}
              throw Error('Downloaded document exceeds the 40 MB local conversion limit');
            }
            chunks.push(Buffer.from(value));
          }
          bytes = Buffer.concat(chunks, total);
        } else {
          bytes = Buffer.from(await response.arrayBuffer());
        }
        if (!bytes.length) throw Error('Downloaded document is empty');
        if (bytes.length > MAX_BYTES) throw Error('Downloaded document exceeds the 40 MB local conversion limit');
        const temp = writeTempDocument(name, bytes);
        try { return await convertFile({ file: temp.file, name, ocr }); } finally { removeTempDocument(temp); }
      } finally {
        clearTimeout(downloadTimer);
        input.signal?.removeEventListener('abort', forwardAbort);
      }
    }
    throw Error('Provide a document url, file path, or base64 data');
  };
  return { convert, isConvertibleDocument, cleanup };
}
module.exports = { CONVERTIBLE_EXT, isConvertibleDocument, extOf, safeName, isPrivateHost, createConverter, convertDocument: (...args) => createConverter().convert(...args) };
