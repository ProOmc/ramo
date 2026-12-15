'use strict';
/**
 * Ramo native email host — IMAP read / SMTP send for the configured account,
 * implemented on Node built-ins only (net/tls): no email API service, no
 * third-party mail libraries, so the packaged app carries it everywhere
 * the source does.
 *
 * Configuration lives in exactly one place: the `email` section of the
 * local config (%APPDATA%\Ramo\api-providers.json, the built-in-key store),
 * shaped as { "account": "you@example.com", "appPassword": "…" } with
 * optional `imap` / `smtp` server overrides ({ host, port, secure });
 * without them the Gmail servers are used. Settings → Connections → Email
 * writes this section. The legacy { defaultAccount, accounts: { <addr>:
 * { password } } } shape is still read. The app password is never logged,
 * never returned by any tool, and no other error path may echo it (errors
 * are sanitized). Environment variables are NOT read for email credentials.
 */

const fs = require('node:fs');
const {readSettings,isSecretUnavailable} = require('./settings-store.cjs');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');

const TOOLS = Object.freeze(['status', 'list', 'search', 'read', 'send', 'labels']);
const IMAP_HOST = 'imap.gmail.com';
const IMAP_PORT = 993;
const SMTP_HOST = 'smtp.gmail.com';
const SMTP_PORT = 587;

function fail(message) {
  throw new Error(message);
}

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

function notConfiguredError(configPath) {
  const err = new Error(
    `Email is not configured: no email account and app password were found in ${configPath || '(no config path)'}. ` +
    'Open Settings → Connections → Email in Ramo, enter your email address and app password, choose Save, then try again.',
  );
  err.code = 'EMAIL_NOT_CONFIGURED';
  return err;
}

function serverConfig(section, name, fallbackHost, fallbackPort, fallbackSecure, configPath) {
  const raw = section && typeof section === 'object' ? section[name] : null;
  const row = raw && typeof raw === 'object' ? raw : {};
  const host = String(row.host || fallbackHost).trim().toLowerCase();
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(host) || host.length > 253) {
    throw invalidConfigError(configPath, `email.${name}.host must be a plain server name like imap.example.com`);
  }
  const port = row.port === undefined || row.port === '' ? fallbackPort : Number(row.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalidConfigError(configPath, `email.${name}.port must be a number between 1 and 65535`);
  return { host, port, secure: row.secure === undefined ? fallbackSecure : !!row.secure };
}

function invalidConfigError(configPath, why) {
  const err = new Error(`Email config is invalid in ${configPath || '(no config path)'}: ${why}. Fix that file (no values are shown here) and retry.`);
  err.code = 'EMAIL_CONFIG_INVALID';
  return err;
}

function isValidAddress(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
}

/**
 * Parse the account + app password out of a parsed api-providers.json
 * object. Canonical shape:
 *   email: { account: "you@example.com", appPassword: "…",
 *            imap: { host, port, secure }, smtp: { host, port, secure } }
 * Server fields are optional everywhere (Gmail defaults apply). Legacy
 * shape (still read):
 *   email: { defaultAccount: "…", accounts: { "…": { password: "…" } } }
 * Throws coded errors (EMAIL_NOT_CONFIGURED / EMAIL_CONFIG_INVALID)
 * whose messages never contain the password.
 */
function parseEmailConfig(data, configPath) {
  const section = data && typeof data === 'object' ? data.email : null;
  if (!section || typeof section !== 'object') throw notConfiguredError(configPath);

  let account = String(section.account ?? section.defaultAccount ?? '').trim().toLowerCase();
  if (!account && section.accounts && typeof section.accounts === 'object') {
    account = String(Object.keys(section.accounts)[0] || '').trim().toLowerCase();
  }
  if (!account) throw notConfiguredError(configPath);
  if (!isValidAddress(account)) throw invalidConfigError(configPath, 'email.account is not a valid email address');

  if (isSecretUnavailable(section, 'appPassword')) throw invalidConfigError(configPath, 'the saved app password could not be opened; replace it in Settings → Connections');
  let password = '';
  if (typeof section.appPassword === 'string') {
    password = section.appPassword;
  } else if (section.accounts && typeof section.accounts === 'object') {
    let row = section.accounts[account];
    if (!row) {
      for (const key of Object.keys(section.accounts)) {
        if (key.toLowerCase() === account) { row = section.accounts[key]; break; }
      }
    }
    if (isSecretUnavailable(row, 'password')) throw invalidConfigError(configPath, 'the saved app password could not be opened; replace it in Settings → Connections');
    if (row && typeof row.password === 'string') password = row.password;
  }
  // Gmail shows app passwords in space-separated groups; the login accepts
  // them without spaces, so normalize before authenticating.
  password = password.replace(/\s+/g, '');
  if (!password) throw notConfiguredError(configPath);
  return {
    account,
    password,
    imap: serverConfig(section, 'imap', IMAP_HOST, IMAP_PORT, true, configPath),
    smtp: serverConfig(section, 'smtp', SMTP_HOST, SMTP_PORT, false, configPath),
  };
}

function loadEmailConfig(configPath, options) {
  if (!configPath || !fs.existsSync(configPath)) throw notConfiguredError(configPath);
  try { return parseEmailConfig(readSettings(configPath, options), configPath); }
  catch (error) {
    if (error?.code === 'RAMO_SETTINGS_JSON') throw invalidConfigError(configPath, 'the file is not valid JSON');
    throw error;
  }
}

/** Status for humans/tools: never throws for config problems, never leaks the password. */
function emailConfigStatus(configPath) {
  const base = {
    ok: true,
    account: '',
    hasAppPassword: false,
    configured: false,
    configPath: configPath || '',
    imapHost: IMAP_HOST,
    imapPort: IMAP_PORT,
    smtpHost: SMTP_HOST,
    smtpPort: SMTP_PORT,
    problem: null,
  };
  try {
    const creds = loadEmailConfig(configPath);
    return { ...base, configured: true, account: creds.account, hasAppPassword: true, imapHost: creds.imap?.host || IMAP_HOST, imapPort: creds.imap?.port || IMAP_PORT, smtpHost: creds.smtp?.host || SMTP_HOST, smtpPort: creds.smtp?.port || SMTP_PORT };
  } catch (error) {
    return { ...base, problem: String(error && error.message ? error.message : error) };
  }
}

function sanitizeSecrets(message, secrets) {
  let text = String(message || '');
  for (const secret of secrets || []) {
    if (secret) text = text.split(secret).join('[redacted]');
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* MIME parsing (headers, encoded words, text extraction)              */
/* ------------------------------------------------------------------ */

function decodeHeaderValue(value) {
  return String(value || '').replace(/=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g, (_m, charset, enc, text) => {
    try {
      const buf = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (_s, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      return buf.toString(String(charset).toLowerCase().includes('utf') ? 'utf8' : 'latin1');
    } catch {
      return text;
    }
  }).trim();
}

function decodeBodyPart(body, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (enc === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (enc === 'quoted-printable') {
    return Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_s, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  }
  return body;
}

function parsePartHeaders(headText) {
  const headers = {};
  for (const line of String(headText || '').split(/\r?\n/)) {
    const continuation = /^\s+/.test(line) && Object.keys(headers).length;
    const key = continuation ? Object.keys(headers).pop() : null;
    const match = /^([^:\s]+):\s*(.*)$/.exec(line);
    if (match && !continuation) headers[match[1].toLowerCase()] = match[2].trim();
    else if (key) headers[key] = `${headers[key]} ${line.trim()}`;
  }
  return headers;
}

function stripHtmlText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ' '; } })
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Minimal recursive MIME text extraction: walks nested multiparts
 * (e.g. mixed -> alternative -> plain, the common Gmail shape), prefers the
 * first non-empty text/plain at any depth, and falls back to stripped
 * text/html. The raw source is size-capped before parsing.
 */
function parseRawMessage(rawInput) {
  let raw = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : String(rawInput || '');
  if (raw.length > 4_000_000) raw = raw.slice(0, 4_000_000);
  const splitAt = raw.search(/\r?\n\r?\n/);
  const headText = splitAt >= 0 ? raw.slice(0, splitAt) : raw;
  const bodyTextRaw = splitAt >= 0 ? raw.slice(splitAt).replace(/^\r?\n\r?\n/, '') : '';
  const headers = parsePartHeaders(headText);
  for (const key of Object.keys(headers)) headers[key] = decodeHeaderValue(headers[key]);

  const plain = [];
  const html = [];
  const collect = (contentType, body, encoding, depth) => {
    if (depth > 8) return;
    const type = String(contentType || 'text/plain').toLowerCase();
    const boundaryMatch = /boundary="?([^";]+)"?/i.exec(type);
    if (/multipart\//i.test(type) && boundaryMatch) {
      for (const part of String(body).split(`--${boundaryMatch[1]}`)) {
        const partSplit = part.search(/\r?\n\r?\n/);
        if (partSplit < 0) continue;
        const partHead = parsePartHeaders(part.slice(0, partSplit));
        const partBody = part.slice(partSplit).replace(/^\r?\n\r?\n/, '');
        collect(partHead['content-type'] || 'text/plain', partBody, partHead['content-transfer-encoding'], depth + 1);
      }
      return;
    }
    const decoded = decodeBodyPart(body, encoding);
    if (/text\/plain/i.test(type)) plain.push(decoded);
    else if (/text\/html/i.test(type)) html.push(decoded);
  };
  collect(headers['content-type'] || 'text/plain', bodyTextRaw, headers['content-transfer-encoding'], 0);

  let text = '';
  for (const candidate of plain) {
    if (candidate.trim()) { text = candidate.trim(); break; }
  }
  if (!text && html.length) text = stripHtmlText(html[0]);
  return { headers, text: text.slice(0, 20000) };
}

/* ------------------------------------------------------------------ */
/* Address helpers                                                     */
/* ------------------------------------------------------------------ */

/** Split an address header on commas that are outside double quotes. */
function splitAddressHeader(value) {
  const out = [];
  let current = '';
  let quoted = false;
  for (const ch of String(value || '')) {
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) { out.push(current); current = ''; }
    else current += ch;
  }
  if (current.trim()) out.push(current);
  return out;
}

function parseAddressList(value) {
  const rows = [];
  for (const part of splitAddressHeader(value)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const angled = /^(.*?)<([^<>]+)>\s*$/.exec(trimmed);
    if (angled) {
      rows.push({
        name: angled[1].trim().replace(/^"|"$/g, ''),
        address: angled[2].trim(),
      });
    } else {
      rows.push({ name: '', address: trimmed });
    }
  }
  return rows;
}

function bareAddress(value) {
  const rows = parseAddressList(value);
  return rows.length ? rows[0].address : String(value || '').trim();
}

function validateRecipientList(value, field) {
  if (/[\r\n]/.test(String(value || ''))) fail(`email_send ${field} must not contain line breaks`);
  const rows = parseAddressList(value);
  if (!rows.length || rows.some((row) => !isValidAddress(row.address))) {
    fail(`email_send requires a valid email address for ${field}`);
  }
  return rows.map((row) => row.address);
}

/* ------------------------------------------------------------------ */
/* Socket plumbing shared by the native IMAP and SMTP clients          */
/* ------------------------------------------------------------------ */

class ChunkReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.chunks = [];
    this.waiters = [];
    this.error = null;
    this.closed = false;
    this._onData = (chunk) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(chunk);
      else this.chunks.push(chunk);
    };
    this._onError = (error) => {
      this.error = error;
      for (const waiter of this.waiters.splice(0)) waiter.reject(error);
    };
    this._onClose = () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('Mail server connection closed'));
    };
    socket.on('data', this._onData);
    socket.on('error', this._onError);
    socket.on('close', this._onClose);
  }

  dispose() {
    this.socket.removeListener('data', this._onData);
    this.socket.removeListener('error', this._onError);
    this.socket.removeListener('close', this._onClose);
  }

  async _nextChunk() {
    if (this.chunks.length) return this.chunks.shift();
    if (this.error) throw this.error;
    if (this.closed) throw new Error('Mail server connection closed');
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async readLine() {
    for (;;) {
      const idx = this.buffer.indexOf(10);
      if (idx >= 0) {
        const line = this.buffer.subarray(0, idx).toString('utf8').replace(/\r$/, '');
        this.buffer = this.buffer.subarray(idx + 1);
        return line;
      }
      this.buffer = Buffer.concat([this.buffer, await this._nextChunk()]);
    }
  }

  async readExact(count) {
    while (this.buffer.length < count) {
      this.buffer = Buffer.concat([this.buffer, await this._nextChunk()]);
    }
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  /** One IMAP response record: a line, optionally ending in a {n} literal. */
  async readImapRecord() {
    const first = await this.readLine();
    const match = /\{(\d+)\}\s*$/.exec(first);
    if (!match) return { text: first, prefix: first, suffix: '', literal: null };
    const literal = await this.readExact(Number(match[1]));
    const suffix = await this.readLine();
    const prefix = first.slice(0, match.index);
    return { text: prefix + literal.toString('utf8') + suffix, prefix, suffix, literal };
  }
}

function waitForConnect(socket, secure, timeoutMs) {
  return new Promise((resolve, reject) => {
    const event = secure ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out connecting to the mail server'));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    const onOk = () => { cleanup(); resolve(); };
    const onError = (error) => { cleanup(); reject(error); };
    function cleanup() {
      clearTimeout(timer);
      socket.removeListener(event, onOk);
      socket.removeListener('error', onError);
    }
    socket.once(event, onOk);
    socket.once('error', onError);
  });
}

function withTimeout(promise, ms, label, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.(); } catch { /* socket already gone */ }
      reject(new Error(`${label} timed out`));
    }, ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function imapQuote(value) {
  const text = String(value ?? '');
  if (/[\r\n]/.test(text)) fail('IMAP value must not contain line breaks');
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const IMAP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function imapDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${String(d.getUTCDate()).padStart(2, '0')}-${IMAP_MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

/* ------------------------------------------------------------------ */
/* Native IMAP client (subset: LOGIN, SELECT, SEARCH, FETCH, LIST)     */
/* ------------------------------------------------------------------ */

class NativeImapClient {
  constructor(options = {}) {
    this.host = options.host || IMAP_HOST;
    this.port = options.port || IMAP_PORT;
    this.secure = options.secure !== false;
    this.user = options.user || '';
    this.pass = options.pass ?? options.password ?? '';
    this.connectImpl = options.connectImpl || null;
    this.timeoutMs = options.timeoutMs || 30000;
    this.tagSeq = 0;
    this.socket = null;
    this.reader = null;
  }

  _openSocket() {
    if (this.connectImpl) return this.connectImpl({ host: this.host, port: this.port, secure: this.secure });
    return this.secure
      ? tls.connect({ host: this.host, port: this.port, servername: this.host })
      : net.connect({ port: this.port, host: this.host });
  }

  _readRecord() {
    return withTimeout(this.reader.readImapRecord(), this.timeoutMs, 'Reading from the IMAP server', () => this.socket?.destroy());
  }

  async connect() {
    this.socket = this._openSocket();
    this.reader = new ChunkReader(this.socket);
    await waitForConnect(this.socket, this.secure, this.timeoutMs);
    const greeting = await this._readRecord();
    if (!/^\*\s+(OK|PREAUTH)\b/.test(greeting.text)) fail(`IMAP server did not greet properly: ${greeting.text.slice(0, 200)}`);
    await this._command(`LOGIN ${imapQuote(this.user)} ${imapQuote(this.pass)}`);
  }

  _nextTag() {
    return `a${++this.tagSeq}`;
  }

  async _command(command) {
    const tag = this._nextTag();
    this.socket.write(`${tag} ${command}\r\n`);
    const untagged = [];
    for (;;) {
      const record = await this._readRecord();
      if (record.text.startsWith(`${tag} `)) {
        const status = record.text.slice(tag.length + 1);
        if (/^OK\b/.test(status)) return { untagged, status };
        // Never echo the command itself: LOGIN carries the password.
        fail(`IMAP command failed: ${status.slice(0, 300)}`);
      }
      untagged.push(record);
    }
  }

  async getMailboxLock(folder) {
    await this._command(`SELECT ${imapQuote(folder)}`);
    return { release() {} };
  }

  async search(query = {}) {
    const parts = [];
    if (query.text) parts.push(`TEXT ${imapQuote(query.text)}`);
    if (query.from) parts.push(`FROM ${imapQuote(query.from)}`);
    if (query.subject) parts.push(`SUBJECT ${imapQuote(query.subject)}`);
    if (query.since) parts.push(`SINCE ${imapDate(query.since)}`);
    if (query.seen === false) parts.push('UNSEEN');
    const { untagged } = await this._command(`UID SEARCH ${parts.length ? parts.join(' ') : 'ALL'}`);
    for (const record of untagged) {
      const match = /^\*\s+SEARCH\b(.*)$/.exec(record.text);
      if (match) return match[1].trim().split(/\s+/).filter(Boolean).map(Number).filter(Number.isFinite);
    }
    return [];
  }

  async list() {
    const { untagged } = await this._command('LIST "" "*"');
    const boxes = [];
    for (const record of untagged) {
      const match = /^\*\s+LIST\s+\(([^)]*)\)\s+\S+\s+(.+)$/.exec(record.text);
      if (!match) continue;
      const path = match[2].trim().replace(/^"|"$/g, '');
      const flags = match[1].split(/\s+/).filter((f) => f.startsWith('\\'));
      boxes.push({
        path,
        name: path.split('/').pop() || path,
        specialUse: flags.find((f) => ['\\Inbox', '\\Sent', '\\Drafts', '\\Trash', '\\All', '\\Flagged'].includes(f)) || '',
      });
    }
    return boxes;
  }

  _parseFetchRecord(record, uid) {
    const aroundLiteral = `${record.prefix} ${record.suffix}`;
    const uidMatch = /UID\s+(\d+)/.exec(aroundLiteral);
    const flagsMatch = /FLAGS\s*\(([^)]*)\)/.exec(aroundLiteral);
    const labelsMatch = /X-GM-LABELS\s*\(([^)]*)\)/.exec(aroundLiteral);
    const headers = record.literal ? parsePartHeaders(record.literal.toString('utf8')) : {};
    for (const key of Object.keys(headers)) headers[key] = decodeHeaderValue(headers[key]);
    const date = headers.date ? new Date(headers.date) : null;
    return {
      uid: uidMatch ? Number(uidMatch[1]) : uid,
      flags: flagsMatch ? flagsMatch[1].split(/\s+/).filter(Boolean) : [],
      labels: labelsMatch ? labelsMatch[1].split(/\s+/).filter(Boolean) : [],
      headers,
      envelope: {
        from: parseAddressList(headers.from || ''),
        to: parseAddressList(headers.to || ''),
        subject: headers.subject || '',
        date: date && !Number.isNaN(date.getTime()) ? date : '',
        messageId: headers['message-id'] || '',
        inReplyTo: headers['in-reply-to'] || '',
        references: headers.references ? headers.references.trim().split(/\s+/).filter(Boolean) : [],
      },
    };
  }

  async *fetch(uids) {
    for (const uid of uids) {
      const { untagged } = await this._command(
        `UID FETCH ${Number(uid)} (FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES)] X-GM-LABELS)`,
      );
      const record = untagged.find((r) => /\bFETCH\b/.test(r.prefix)) || untagged[0];
      if (!record) continue;
      const parsed = this._parseFetchRecord(record, Number(uid));
      yield {
        uid: parsed.uid,
        envelope: parsed.envelope,
        flags: parsed.flags,
        labels: parsed.labels,
        internalDate: parsed.envelope.date || undefined,
      };
    }
  }

  async fetchOne(uid) {
    const { untagged } = await this._command(`UID FETCH ${Number(uid)} (FLAGS BODY.PEEK[] X-GM-LABELS)`);
    const record = untagged.find((r) => /\bFETCH\b/.test(r.prefix)) || untagged[0];
    if (!record) return false;
    const parsed = this._parseFetchRecord(record, Number(uid));
    return {
      uid: parsed.uid,
      envelope: parsed.envelope,
      flags: parsed.flags,
      labels: parsed.labels,
      source: record.literal || Buffer.alloc(0),
    };
  }

  async logout() {
    try {
      if (this.socket) {
        await withTimeout(this._command('LOGOUT'), 3000, 'IMAP logout', () => this.socket?.destroy());
      }
    } catch { /* already closed */ } finally {
      try { this.socket?.destroy(); } catch { /* already closed */ }
    }
  }

  close() {
    try { this.socket?.destroy(); } catch { /* already closed */ }
  }
}

/* ------------------------------------------------------------------ */
/* Native SMTP transport (STARTTLS + AUTH LOGIN, plain-text send)      */
/* ------------------------------------------------------------------ */

function encodeHeaderValue(value) {
  const text = String(value || '');
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function createNativeSmtpTransport(creds, options = {}) {
  const host = options.host || SMTP_HOST;
  const port = options.port || SMTP_PORT;
  const secure = !!options.secure;
  const requireTls = options.requireTls !== undefined ? !!options.requireTls : !secure;
  const connectImpl = options.connectImpl || null;
  const timeoutMs = options.timeoutMs || 30000;
  const secrets = [creds?.password, creds?.password ? Buffer.from(creds.password).toString('base64') : ''].filter(Boolean);

  function openSocket() {
    if (connectImpl) return connectImpl({ host, port, secure });
    return secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ port, host });
  }

  async function readResponse(reader, socket) {
    const lines = [];
    let code = 0;
    for (;;) {
      const line = await withTimeout(reader.readLine(), timeoutMs, 'Reading from the SMTP server', () => socket.destroy());
      const match = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (!match) fail(`Unexpected SMTP reply: ${sanitizeSecrets(line.slice(0, 200), secrets)}`);
      code = Number(match[1]);
      lines.push(line);
      if (match[2] !== '-') break;
    }
    return { code, text: lines.join('\n') };
  }

  function expect(response, codes, what) {
    if (!codes.includes(response.code)) {
      fail(sanitizeSecrets(`SMTP ${what} failed (${response.code}): ${response.text.slice(0, 300)}`, secrets));
    }
    return response;
  }

  async function command(reader, socket, line) {
    socket.write(`${line}\r\n`);
    return readResponse(reader, socket);
  }

  async function ehlo(reader, socket) {
    const response = expect(await command(reader, socket, 'EHLO [127.0.0.1]'), [250], 'EHLO');
    const extensions = new Set();
    for (const row of response.text.split('\n').slice(1)) {
      const keyword = row.slice(4).trim().split(/[\s=]/)[0].toUpperCase();
      if (keyword) extensions.add(keyword);
    }
    return extensions;
  }

  async function connectAndAuth() {
    let socket = openSocket();
    let reader = new ChunkReader(socket);
    try {
      await waitForConnect(socket, secure, timeoutMs);
      expect(await readResponse(reader, socket), [220], 'connect');

      let extensions = await ehlo(reader, socket);
      if (!secure && extensions.has('STARTTLS')) {
        expect(await command(reader, socket, 'STARTTLS'), [220], 'STARTTLS');
        reader.dispose(); // detach plaintext listeners before the TLS wrap takes the socket
        socket = await new Promise((resolve, reject) => {
          const upgraded = tls.connect({ socket, servername: host });
          const timer = setTimeout(() => reject(new Error('Timed out starting TLS with the SMTP server')), timeoutMs);
          if (timer.unref) timer.unref();
          upgraded.once('secureConnect', () => { clearTimeout(timer); resolve(upgraded); });
          upgraded.once('error', (error) => { clearTimeout(timer); reject(error); });
        });
        reader = new ChunkReader(socket);
        extensions = await ehlo(reader, socket);
      } else if (requireTls && !secure) {
        fail('SMTP server does not offer STARTTLS; refusing to send the account password over a plaintext connection');
      }

      if (!extensions.has('AUTH')) fail('SMTP server does not offer AUTH; refusing to send without authentication');
      expect(await command(reader, socket, 'AUTH LOGIN'), [334], 'authentication');
      socket.write(`${Buffer.from(creds.user, 'utf8').toString('base64')}\r\n`);
      expect(await readResponse(reader, socket), [334], 'authentication');
      socket.write(`${Buffer.from(creds.password, 'utf8').toString('base64')}\r\n`);
      expect(await readResponse(reader, socket), [235], 'authentication');
      return { socket, reader };
    } catch (error) {
      try { socket.destroy(); } catch { /* already closed */ }
      throw error;
    }
  }

  return {
    /** Sign in and hang up without sending: proves host, port, TLS and credentials. */
    async verify() {
      const { socket, reader } = await connectAndAuth();
      try { await command(reader, socket, 'QUIT'); } catch { /* closing anyway */ }
      finally { try { socket.destroy(); } catch { /* already closed */ } }
      return { ok: true };
    },
    async sendMail(message) {
      const toList = validateRecipientList(message.to, 'to');
      const ccList = message.cc ? validateRecipientList(message.cc, 'cc') : [];
      const fromAddress = bareAddress(message.from) || creds.user;
      const { socket, reader } = await connectAndAuth();
      try {
        expect(await command(reader, socket, `MAIL FROM:<${fromAddress}>`), [250], 'MAIL FROM');
        for (const recipient of [...toList, ...ccList]) {
          expect(await command(reader, socket, `RCPT TO:<${recipient}>`), [250, 251], 'RCPT TO');
        }
        expect(await command(reader, socket, 'DATA'), [354], 'DATA');

        const domain = String(creds.user).split('@')[1] || 'localhost';
        const messageId = `<${crypto.randomUUID()}@${domain}>`;
        const bodyBase64 = Buffer.from(String(message.text ?? ''), 'utf8').toString('base64');
        const bodyLines = (bodyBase64.match(/.{1,76}/g) || []).join('\r\n');
        const headers = [
          `From: ${encodeHeaderValue(message.from)}`,
          `To: ${encodeHeaderValue(message.to)}`,
          ...(ccList.length ? [`Cc: ${encodeHeaderValue(message.cc)}`] : []),
          `Subject: ${encodeHeaderValue(message.subject)}`,
          `Date: ${new Date().toUTCString()}`,
          `Message-ID: ${messageId}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: base64',
        ];
        socket.write(`${headers.join('\r\n')}\r\n\r\n${bodyLines}\r\n.\r\n`);
        const accepted = expect(await readResponse(reader, socket), [250], 'message body');
        try { await command(reader, socket, 'QUIT'); } catch { /* closing anyway */ }
        return { messageId, response: accepted.text };
      } finally {
        try { socket.destroy(); } catch { /* already closed */ }
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Email host: config, tool dispatch, validation, deadlines            */
/* ------------------------------------------------------------------ */

function createEmailHost(options = {}) {
  const configPath = options.configPath || '';
  const imapFactory = options.imapFactory || null;
  const smtpFactory = options.smtpFactory || null;
  let queue = Promise.resolve();

  function loadCredentials() {
    const creds = loadEmailConfig(configPath);
    return { user: creds.account, password: creds.password, imap: creds.imap, smtp: creds.smtp };
  }

  function defaultImapClient(creds) {
    return new NativeImapClient({
      host: creds.imap?.host || IMAP_HOST,
      port: creds.imap?.port || IMAP_PORT,
      secure: creds.imap ? creds.imap.secure !== false : true,
      user: creds.user,
      pass: creds.password,
    });
  }

  function defaultSmtpTransport(creds) {
    return createNativeSmtpTransport(
      { user: creds.user, password: creds.password },
      { host: creds.smtp?.host || SMTP_HOST, port: creds.smtp?.port || SMTP_PORT, secure: !!creds.smtp?.secure },
    );
  }

  async function withImap(fn) {
    const creds = loadCredentials();
    const client = imapFactory ? imapFactory(creds) : defaultImapClient(creds);
    try {
      await client.connect();
      return await fn(client, creds);
    } catch (error) {
      // Belt and braces: no downstream error may echo the app password.
      throw new Error(sanitizeSecrets(error && error.message ? error.message : String(error), [creds.password]));
    } finally {
      // Bounded logout: a stuck logout must not hold the operation (and
      // with it the serial email queue) open forever.
      try {
        const outcome = await Promise.race([
          Promise.resolve(client.logout()).then(() => 'ok', () => 'err'),
          new Promise((resolve) => { const t = setTimeout(() => resolve('timeout'), 5000); t.unref?.(); }),
        ]);
        if (outcome === 'timeout') { try { client.close?.(); } catch { /* already closed */ } }
      } catch { /* already closed */ }
    }
  }

  function cleanFolder(args) {
    const folder = String(args.folder || 'INBOX').trim();
    if (!folder || folder.length > 200 || /[\r\n]/.test(folder)) fail('email folder must be a non-empty mailbox path');
    return folder;
  }

  function parseLimit(args) {
    const n = Number(args.limit);
    return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(Math.trunc(n), 100)) : 20;
  }

  function mapMessage(item) {
    const envelope = item.envelope || {};
    const from = (envelope.from || []).map((row) => row.name ? `${row.name} <${row.address}>` : row.address).join(', ');
    const to = (envelope.to || []).map((row) => row.name ? `${row.name} <${row.address}>` : row.address).join(', ');
    const references = Array.isArray(envelope.references) ? envelope.references : [];
    const messageId = envelope.messageId || '';
    return {
      uid: item.uid,
      from,
      to,
      subject: envelope.subject || '',
      date: envelope.date ? new Date(envelope.date).toISOString() : '',
      messageId,
      inReplyTo: envelope.inReplyTo || '',
      references,
      threadId: references[0] || messageId,
      labels: Array.isArray(item.labels) ? item.labels : [],
      unread: Array.isArray(item.flags) ? !item.flags.includes('\\Seen') : !(item.flags && typeof item.flags.has === 'function' && item.flags.has('\\Seen')),
    };
  }

  async function fetchMapped(client, uids) {
    const out = [];
    const stream = client.fetch(uids, { uid: true, envelope: true, flags: true, internalDate: true, labels: true });
    for await (const item of stream) out.push(mapMessage(item));
    return out;
  }

  async function runToolInner(tool, args = {}) {
    if (!TOOLS.includes(String(tool))) fail('Unsupported email operation: ' + String(tool));

    if (tool === 'status') {
      // Local-only: reports configuration state without connecting anywhere.
      return emailConfigStatus(configPath);
    }

    if (tool === 'send') {
      const to = String(args.to || '').trim();
      const subject = String(args.subject || '').trim();
      const text = String(args.text ?? '');
      if (!to) fail('email_send requires a recipient (to)');
      if (!subject) fail('email_send requires a subject');
      if (/[\r\n]/.test(subject)) fail('email_send subject must not contain line breaks');
      if (subject.length > 500) fail('email_send subject is too long (max 500 characters)');
      if (text.length > 200000) fail('email_send text is too large (max 200000 characters)');
      validateRecipientList(to, 'to');
      if (args.cc) validateRecipientList(String(args.cc), 'cc');
      const creds = loadCredentials();
      const transport = smtpFactory ? smtpFactory(creds) : defaultSmtpTransport(creds);
      let info;
      try {
        info = await transport.sendMail({
          from: `Ramo <${creds.user}>`,
          to,
          cc: args.cc ? String(args.cc) : undefined,
          subject,
          text,
        });
      } catch (error) {
        throw new Error(sanitizeSecrets(error && error.message ? error.message : String(error), [creds.password, Buffer.from(creds.password).toString('base64')]));
      }
      return { ok: true, messageId: info.messageId || '', response: info.response || '' };
    }

    if (tool === 'labels') {
      return withImap(async (client) => {
        const boxes = await client.list();
        return {
          ok: true,
          mailboxes: (boxes || []).map((box) => ({
            path: box.path,
            name: box.name || box.path,
            specialUse: box.specialUse || '',
            ...(box.status && typeof box.status === 'object' ? { messages: box.status.messages ?? null, unseen: box.status.seen === false ? null : (box.status.unseen ?? null) } : {}),
          })),
        };
      });
    }

    if (tool === 'list') {
      const folder = cleanFolder(args);
      const limit = parseLimit(args);
      return withImap(async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const query = args.unreadOnly ? { seen: false } : {};
          const uids = (await client.search(query)) || [];
          const picked = uids.slice(-limit).reverse();
          const messages = picked.length ? await fetchMapped(client, picked) : [];
          return { ok: true, folder, count: messages.length, messages };
        } finally {
          lock.release();
        }
      });
    }

    if (tool === 'search') {
      const folder = cleanFolder(args);
      const limit = parseLimit(args);
      const query = {};
      if (args.text) query.text = String(args.text);
      if (args.from) query.from = String(args.from);
      if (args.subject) query.subject = String(args.subject);
      if (args.since) {
        const since = new Date(String(args.since));
        if (Number.isNaN(since.getTime())) fail('email_search requires a valid date for since');
        query.since = since;
      }
      if (args.unreadOnly) query.seen = false;
      return withImap(async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const uids = (await client.search(query)) || [];
          const picked = uids.slice(-limit).reverse();
          const messages = picked.length ? await fetchMapped(client, picked) : [];
          return { ok: true, folder, query, count: messages.length, messages };
        } finally {
          lock.release();
        }
      });
    }

    if (tool === 'read') {
      const folder = cleanFolder(args);
      const uid = Number(args.uid);
      if (!Number.isInteger(uid) || uid <= 0) fail('email_read requires a positive message uid');
      return withImap(async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const item = await client.fetchOne(uid, { uid: true, envelope: true, labels: true, source: true });
          if (!item) fail('Message not found: ' + uid);
          const parsed = parseRawMessage(item.source || '');
          return {
            ok: true,
            uid: item.uid,
            headers: {
              from: parsed.headers.from || '',
              to: parsed.headers.to || '',
              subject: parsed.headers.subject || (item.envelope && item.envelope.subject) || '',
              date: parsed.headers.date || '',
              messageId: parsed.headers['message-id'] || '',
              inReplyTo: parsed.headers['in-reply-to'] || '',
              references: parsed.headers.references || '',
            },
            labels: Array.isArray(item.labels) ? item.labels : [],
            text: parsed.text,
          };
        } finally {
          lock.release();
        }
      });
    }

    fail('Unreachable email operation');
  }

  function runTool(tool, args = {}) {
    // Hard deadline per operation: one hung IMAP/SMTP call settles as a
    // timeout instead of wedging every later email call behind it.
    const withDeadline = async () => {
      let timer;
      try {
        return await Promise.race([
          runToolInner(tool, args),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`email_${String(tool)} timed out after 120 seconds`)), 120_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const run = queue.then(withDeadline);
    queue = run.catch(() => {});
    return run;
  }

  return Object.freeze({ tools: TOOLS, runTool });
}

module.exports = {
  createEmailHost,
  parseRawMessage,
  TOOLS,
  loadEmailConfig,
  parseEmailConfig,
  emailConfigStatus,
  NativeImapClient,
  createNativeSmtpTransport,
  IMAP_HOST,
  SMTP_HOST,
};
