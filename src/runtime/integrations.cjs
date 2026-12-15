'use strict';
/**
 * Connections configuration service (Settings → Connections, desktop and web).
 *
 * Owns exactly three sections of the existing local config file
 * (%APPDATA%\Ramo\api-providers.json — the OS-protected credential store the
 * cloud providers use): `discord`, `email`, and `webPhone`. Nothing else in
 * the file is read for writing, reordered conceptually, or removed: every
 * save re-reads the file fresh, mutates only the named section, and writes
 * it back. An empty secret in a patch means "keep the saved value"; removing
 * a secret always takes an explicit clear flag. Status objects never carry
 * secret values — only a masked hint (last four characters).
 *
 * Runtime precedence is unchanged and lives in the consumers: environment
 * variables still win over file values (RAMO_DISCORD_TOKEN,
 * RAMO_WEB_TOKEN, RAMO_WEB_HOST, RAMO_WEB_PORT), and the legacy email shape
 * ({ defaultAccount, accounts }) is still read by email-host.cjs.
 */

const {readSettings: readConfig,updateSettings,isSecretUnavailable} = require('./settings-store.cjs');
const { execFile } = require('node:child_process');
const { NativeImapClient, createNativeSmtpTransport, loadEmailConfig, IMAP_HOST, SMTP_HOST } = require('./email-host.cjs');

const DEFAULT_WEB_PORT = 8787;
const EMAIL_PRESETS = Object.freeze({
  gmail: Object.freeze({ label: 'Gmail', imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 587, secure: false } }),
  outlook: Object.freeze({ label: 'Outlook / Microsoft 365', imap: { host: 'outlook.office365.com', port: 993, secure: true }, smtp: { host: 'smtp-mail.outlook.com', port: 587, secure: false } }),
  icloud: Object.freeze({ label: 'iCloud Mail', imap: { host: 'imap.mail.me.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.me.com', port: 587, secure: false } }),
  yahoo: Object.freeze({ label: 'Yahoo Mail', imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true } }),
  custom: Object.freeze({ label: 'Custom server', imap: null, smtp: null }),
});

function maskSecret(value) {
  const text = typeof value === 'string' ? value : '';
  return text ? '••••' + (text.length > 4 ? text.slice(-4) : '') : null;
}

function cleanHost(value, field) {
  const host = String(value ?? '').trim().toLowerCase();
  if (!host || host.length > 253 || /[\s/:@[\]]/.test(host) || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(host)) {
    throw new Error(`${field} must be a plain server name like imap.example.com (no https:// prefix, no port).`);
  }
  return host;
}

function cleanPort(value, field) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${field} must be a port number between 1 and 65535.`);
  return port;
}

function serverFrom(section, name, fallback) {
  const raw = section && typeof section === 'object' ? section[name] : null;
  const row = raw && typeof raw === 'object' ? raw : {};
  let host = String(row.host || fallback.host).trim().toLowerCase();
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(host)) host = fallback.host;
  const port = Number(row.port) || fallback.port;
  return { host, port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback.port, secure: row.secure === undefined ? fallback.secure : !!row.secure };
}

function discordStatus(section) {
  const row = section && typeof section === 'object' ? section : {};
  const rawList = Array.isArray(row.allowlist) ? row.allowlist : Array.isArray(row.allowUserIds) ? row.allowUserIds : [];
  const tokenUnavailable = isSecretUnavailable(row, 'token');
  const token = typeof row.token === 'string' ? row.token.trim() : '';
  return {
    configured: token.length > 0,
    enabled: row.enabled === true,
    hasToken: tokenUnavailable || token.length > 0,
    tokenMasked: maskSecret(token),
    ...(tokenUnavailable ? { tokenUnavailable: true } : {}),
    appId: String(row.appId || '').trim(),
    allowlist: rawList.map((value) => String(value).trim()).filter(Boolean),
  };
}

function emailAccountOf(section) {
  const row = section && typeof section === 'object' ? section : {};
  let account = String(row.account ?? row.defaultAccount ?? '').trim().toLowerCase();
  if (!account && row.accounts && typeof row.accounts === 'object') account = String(Object.keys(row.accounts)[0] || '').trim().toLowerCase();
  return account;
}

function emailSecretOf(section, account) {
  const row = section && typeof section === 'object' ? section : {};
  if (typeof row.appPassword === 'string' && row.appPassword.trim()) return row.appPassword;
  if (row.accounts && typeof row.accounts === 'object') {
    const entry = row.accounts[account] || Object.values(row.accounts)[0];
    if (entry && typeof entry.password === 'string') return entry.password;
  }
  return '';
}

function statusFromData(data) {
  const email = data && typeof data === 'object' ? data.email : null;
  const account = emailAccountOf(email);
  const secret = emailSecretOf(email, account);
  const webPhone = data && typeof data === 'object' && data.webPhone && typeof data.webPhone === 'object' ? data.webPhone : {};
  const passwordUnavailable = isSecretUnavailable(email, 'appPassword') || (!secret && isSecretUnavailable(email?.accounts?.[account] || Object.values(email?.accounts || {})[0], 'password'));
  const phoneTokenUnavailable = isSecretUnavailable(webPhone, 'token');
  const webToken = typeof webPhone.token === 'string' ? webPhone.token.trim() : '';
  const port = Number(webPhone.port);
  return {
    discord: discordStatus(data && typeof data === 'object' ? data.discord : null),
    email: {
      configured: !!account && !!secret && !passwordUnavailable,
      account,
      hasPassword: passwordUnavailable || !!secret,
      passwordMasked: passwordUnavailable ? null : maskSecret(secret),
      ...(passwordUnavailable ? { passwordUnavailable: true } : {}),
      imap: serverFrom(email, 'imap', EMAIL_PRESETS.gmail.imap),
      smtp: serverFrom(email, 'smtp', EMAIL_PRESETS.gmail.smtp),
    },
    webPhone: {
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_WEB_PORT,
      hasToken: phoneTokenUnavailable || !!webToken,
      tokenMasked: maskSecret(webToken),
      ...(phoneTokenUnavailable ? { tokenUnavailable: true } : {}),
    },
  };
}

function applyIntegrationsPatch(data, patch = {}) {
  const next = JSON.parse(JSON.stringify(data && typeof data === 'object' && !Array.isArray(data) ? data : {}));
  if (patch.discord && typeof patch.discord === 'object') {
    const input = patch.discord;
    const section = next.discord && typeof next.discord === 'object' ? next.discord : {};
    const oldToken = section.token, oldAppId = section.appId;
    if (input.clearToken === true) delete section.token;
    else if (typeof input.token === 'string' && input.token.trim()) {
      if (input.token.trim().length > 500) throw new Error('That Discord bot token looks too long — paste the token from the Discord Developer Portal.');
      section.token = input.token.trim();
    }
    if (typeof input.appId === 'string') {
      const appId = input.appId.trim();
      if (appId.length > 64) throw new Error('That Application ID looks too long — copy the numeric ID from the Discord Developer Portal.');
      if (appId) section.appId = appId; else delete section.appId;
    }
    if (Array.isArray(input.allowlist)) {
      const seen = new Set();
      section.allowlist = input.allowlist
        .map((value) => String(value).trim())
        .filter((value) => value && !seen.has(value) && seen.add(value))
        .slice(0, 100);
    }
    // Save/Test never turn the bot on. A different identity, explicit
    // removal, or clearing every allowed user requires a fresh Start.
    if (input.clearToken === true || section.token !== oldToken || section.appId !== oldAppId
        || (Array.isArray(input.allowlist) && !section.allowlist.length)) section.enabled = false;
    if (Object.keys(section).length) next.discord = section; else delete next.discord;
  }
  if (patch.email && typeof patch.email === 'object') {
    const input = patch.email;
    const section = next.email && typeof next.email === 'object' ? next.email : {};
    if (input.clearPassword === true) { delete section.appPassword; delete section.accounts; }
    else if (typeof input.appPassword === 'string' && input.appPassword.trim()) section.appPassword = input.appPassword.trim();
    if (typeof input.account === 'string') {
      const account = input.account.trim().toLowerCase();
      if (!account || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) throw new Error('Enter a valid email address for this account.');
      section.account = account;
    }
    for (const name of ['imap', 'smtp']) {
      if (input[name] && typeof input[name] === 'object') {
        const current = section[name] && typeof section[name] === 'object' ? section[name] : {};
        if (input[name].host !== undefined && String(input[name].host).trim()) current.host = cleanHost(input[name].host, `Email ${name} server`);
        if (input[name].port !== undefined && input[name].port !== '' && input[name].port !== null) current.port = cleanPort(input[name].port, `Email ${name} port`);
        if (typeof input[name].secure === 'boolean') current.secure = input[name].secure;
        section[name] = current;
      }
    }
    next.email = section;
  }
  if (patch.webPhone && typeof patch.webPhone === 'object') {
    const input = patch.webPhone;
    const section = next.webPhone && typeof next.webPhone === 'object' ? next.webPhone : {};
    if (input.clearToken === true) delete section.token;
    else if (typeof input.token === 'string' && input.token.trim()) {
      if (input.token.trim().length > 500) throw new Error('That phone access token looks too long.');
      section.token = input.token.trim();
    }
    if (input.port !== undefined && input.port !== '' && input.port !== null) section.port = cleanPort(input.port, 'Phone access port');
    if (Object.keys(section).length) next.webPhone = section; else delete next.webPhone;
  }
  return next;
}

function loadIntegrationsStatus(configPath, options) {
  return statusFromData(readConfig(configPath, options));
}

function saveIntegrations(configPath, patch = {}, options) {
  return updateSettings(configPath, (data) => {
    const next = applyIntegrationsPatch(data, patch);
    // applyIntegrationsPatch only touches its own sections. Apply deletions
    // explicitly so clearing the last token cannot leave a stale section.
    for (const key of ['discord', 'email', 'webPhone']) {
      if (Object.hasOwn(next, key)) data[key] = next[key]; else delete data[key];
    }
    return statusFromData(next);
  }, options);
}

function resolveDiscordToken({ token = '', configPath = '', env = process.env, secretCodec } = {}) {
  const fromEnv = String(env.RAMO_DISCORD_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const provided = String(token || '').trim();
  if (provided) return provided;
  return String(readConfig(configPath, {secretCodec}).discord?.token || '').trim();
}

async function testDiscordConnection(options = {}) {
  const token = resolveDiscordToken(options);
  if (!token) throw new Error('No Discord bot token is saved yet. Paste the token below and choose Save first.');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('Network access is unavailable in this process.');
  let response;
  try {
    response = await fetchImpl('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bot ${token}` } });
  } catch { throw new Error('Could not reach Discord. Check this computer\u2019s internet connection, then try again.'); }
  if (response.status === 401) throw new Error('Discord rejected this token. Copy a fresh token from the Bot page in the Discord Developer Portal (reset it there if needed) and save it again.');
  if (!response.ok) throw new Error(`Discord answered with status ${response.status}. Wait a moment and try the test again.`);
  let body = null;
  try { body = typeof response.json === 'function' ? await response.json() : null; } catch { body = null; }
  return { ok: true, botId: String(body?.id || ''), botName: String(body?.username || '') };
}

async function testEmailConnection(options = {}) {
  const creds = options.creds || loadEmailConfig(options.configPath || '', options);
  const imapFactory = options.imapFactory || ((c) => new NativeImapClient({
    host: c.imap?.host || IMAP_HOST, port: c.imap?.port || 993, secure: c.imap ? c.imap.secure !== false : true,
    user: c.account, pass: c.password,
  }));
  const smtpFactory = options.smtpFactory || ((c) => createNativeSmtpTransport(
    { user: c.account, password: c.password },
    { host: c.smtp?.host || SMTP_HOST, port: c.smtp?.port || 587, secure: !!c.smtp?.secure },
  ));
  const clean = (error) => new Error(String(error?.message || error).split(creds.password).join('[hidden]'));
  let client = null;
  try {
    client = imapFactory(creds);
    await client.connect();
  } catch (error) { throw clean(error); }
  finally {
    if (client) {
      try {
        const outcome = await Promise.race([
          Promise.resolve(client.logout()).then(() => 'ok', () => 'err'),
          new Promise((resolve) => { const t = setTimeout(() => resolve('timeout'), 5000); t.unref?.(); }),
        ]);
        if (outcome === 'timeout') { try { client.close?.(); } catch { /* already closed */ } }
      } catch { /* already closed */ }
    }
  }
  const transport = smtpFactory(creds);
  try { await transport.verify(); }
  catch (error) { throw clean(error); }
  return { ok: true, account: creds.account, imapHost: creds.imap?.host || IMAP_HOST, smtpHost: creds.smtp?.host || SMTP_HOST };
}

function parseTailscaleStatusJson(text) {
  let data;
  try { data = JSON.parse(String(text || '')); } catch { return null; }
  const self = data && typeof data === 'object' ? data.Self : null;
  if (!self || typeof self !== 'object') return null;
  const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.map((v) => String(v)) : [];
  return {
    installed: true,
    online: data.BackendState === 'Running',
    state: String(data.BackendState || ''),
    dnsName: String(self.DNSName || '').replace(/\.$/, ''),
    hostName: String(self.HostName || ''),
    ips,
  };
}

function defaultRunner(args) {
  return new Promise((resolve, reject) => {
    execFile('tailscale', args, { encoding: 'utf8', timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error) { error.stdout = stdout ? String(stdout) : ''; reject(error); return; }
      resolve({ stdout: String(stdout || '') });
    });
  });
}

async function tailscaleStatus(options = {}) {
  const run = options.runner || defaultRunner;
  try {
    const { stdout } = await run(['status', '--json']);
    const parsed = parseTailscaleStatusJson(stdout);
    if (parsed) return { ...parsed, address: parsed.ips.find((ip) => /^100\./.test(ip)) || null };
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTFOUND')) return { installed: false, online: false, state: 'not-installed', dnsName: '', hostName: '', ips: [], address: null };
    // Installed but not signed in / unreachable: fall through to the IP probe for a clearer answer.
  }
  try {
    const { stdout } = await run(['ip', '-4']);
    const ips = String(stdout || '').split(/\r?\n/).map((v) => v.trim()).filter((v) => /^100\.\d+\.\d+\.\d+$/.test(v));
    if (ips.length) return { installed: true, online: true, state: 'Running', dnsName: '', hostName: '', ips, address: ips[0] };
    return { installed: true, online: false, state: 'No address', dnsName: '', hostName: '', ips: [], address: null };
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTFOUND')) return { installed: false, online: false, state: 'not-installed', dnsName: '', hostName: '', ips: [], address: null };
    return { installed: true, online: false, state: 'unavailable', dnsName: '', hostName: '', ips: [], address: null };
  }
}

module.exports = {
  EMAIL_PRESETS,
  DEFAULT_WEB_PORT,
  maskSecret,
  readConfig,
  statusFromData,
  loadIntegrationsStatus,
  applyIntegrationsPatch,
  saveIntegrations,
  testDiscordConnection,
  testEmailConnection,
  parseTailscaleStatusJson,
  tailscaleStatus,
};
