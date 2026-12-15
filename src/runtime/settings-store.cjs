'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const SECRET_TYPE = 'ramo-dpapi-v1';
const SECRET_ERROR = 'Windows credential protection is unavailable. Your saved settings were not overwritten. Try again from the same Windows account, or re-enter the credential.';
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// Both Electron and the packaged Node gateway run as the current Windows user.
// Use fixed code and stdin, so credentials never appear in arguments or shell commands.
const DPAPI_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Security
$q = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$out = [Collections.Generic.List[object]]::new()
foreach ($item in $q.values) {
  if ($q.mode -eq 'protect') {
    $bytes = [Text.Encoding]::UTF8.GetBytes([string]$item)
    $out.Add([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)))
  } elseif ($q.mode -eq 'unprotect') {
    try {
      $bytes = [Convert]::FromBase64String([string]$item)
      $out.Add([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)))
    } catch { $out.Add($null) }
  } else {
    throw 'Invalid protection request'
  }
}
[Console]::Out.Write((ConvertTo-Json -Compress -InputObject ($out.ToArray())))
`;

function windowsCodec(mode, values) {
  if (process.platform !== 'win32') throw new Error(SECRET_ERROR);
  const root = process.env.SystemRoot;
  if (!root || !path.win32.isAbsolute(root)) throw new Error(SECRET_ERROR);
  const executable = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // A failure may carry stdin, stderr or structured child details: never surface it.
  try {
    const result = execFileSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(DPAPI_SCRIPT, 'utf16le').toString('base64')], {
      input: JSON.stringify({ mode, values }), encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: 'pipe',
      maxBuffer: 2 * 1024 * 1024,
    });
    const output = JSON.parse(result.trim());
    if (!Array.isArray(output) || output.length !== values.length || !output.every((value) => (typeof value === 'string' && value.length) || (mode === 'unprotect' && value === null))) throw new Error(SECRET_ERROR);
    return output;
  } catch {
    throw new Error(SECRET_ERROR);
  }
}

const windowsCache = new Map();
const codecs = new WeakMap();

// Credential storage follows the build mode (owner decision, Dec 2026):
// the public build encrypts secrets with Windows DPAPI so other programs
// running as the same user cannot casually read them; the personal build
// deliberately keeps the plain-text local store the owner scripts against
// (OpenCode-style external configuration). Mode comes from RAMO_APP_MODE,
// else the app-mode.json shipped beside this module in built layouts
// (copied by tools/build.mjs) or under src/config in source layouts.
// Unknown mode defaults to public (protected), never to plain.
let cachedAppMode = null;
function resolveAppMode() {
  // An explicit env override always wins (and is never cached), so tests and
  // launchers can pin a mode for one process without touching the build.
  const fromEnv = String(process.env.RAMO_APP_MODE || '').trim().toLowerCase();
  if (fromEnv === 'personal' || fromEnv === 'public') return fromEnv;
  if (cachedAppMode) return cachedAppMode;
  const candidates = [
    path.join(__dirname, 'app-mode.json'),
    path.join(__dirname, '..', 'config', 'app-mode.json'),
    path.join(__dirname, '..', '..', 'src', 'config', 'app-mode.json'),
    path.join(__dirname, '..', '..', '..', 'src', 'config', 'app-mode.json'),
  ];
  for (const candidate of candidates) {
    try {
      const mode = JSON.parse(fs.readFileSync(candidate, 'utf8'))?.mode;
      if (mode === 'personal' || mode === 'public') { cachedAppMode = mode; return cachedAppMode; }
    } catch { /* try the next layout */ }
  }
  cachedAppMode = 'public';
  return cachedAppMode;
}

function plainCodec(mode, values) { return values.slice(); }
plainCodec.plain = true;

function defaultCodec() {
  return resolveAppMode() === 'personal' ? plainCodec : windowsCodec;
}

function secretFields(data) {
  const fields = [];
  function add(row, key) { if (isRecord(row) && Object.hasOwn(row, key)) fields.push([row, key]); }
  for (const row of [...data.providers, ...(Array.isArray(data.known) ? data.known : [])]) add(row, 'key');
  add(data.discord, 'token');
  add(data.webPhone, 'token');
  add(data.email, 'appPassword');
  if (isRecord(data.email?.accounts)) for (const row of Object.values(data.email.accounts)) add(row, 'password');
  return fields;
}

function readRaw(file) {
  if (!file) return { version: 1, providers: [] };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT') return { version: 1, providers: [] }; throw error; }
  let data;
  try { data = JSON.parse(raw); }
  catch { throw Object.assign(new Error('Your saved settings file could not be read (it is not valid JSON). Nothing was overwritten.'), {code:'RAMO_SETTINGS_JSON'}); }
  if (!isRecord(data) || (data.version !== undefined && data.version !== 1) || (data.providers !== undefined && !Array.isArray(data.providers))) {
    throw new Error('Saved API provider settings could not be read. Nothing was overwritten.');
  }
  // Accept legacy installations and files made by the old Connections-first flow.
  data.version = 1;
  data.providers ??= [];
  return data;
}

function runCodec(codec, mode, values) {
  try {
    const output = codec(mode, values);
    if (!Array.isArray(output) || output.length !== values.length || !output.every((value) => typeof value === 'string' && value.length)) throw new Error();
    return output;
  } catch {
    throw new Error(SECRET_ERROR);
  }
}

// An unreadable envelope is kept in the file but is never returned as a
// usable secret. Metadata is per decoded row and cannot be serialized to
// a renderer, mistakenly used as a password, or copied to logs.
const unavailableRows = new WeakMap();
function isSecretUnavailable(row, key) {
  return isRecord(row) && (unavailableRows.get(row)?.has(key) === true || isRecord(row[key]));
}
function decodedView(data) {
  for (const [row, key] of secretFields(data)) {
    if (!isRecord(row[key])) continue;
    if (!unavailableRows.has(row)) unavailableRows.set(row, new Set());
    unavailableRows.get(row).add(key);
    delete row[key];
  }
  return data;
}

function unprotectAvailable(codec, values) {
  if (!values.length) return [];
  if (codec.plain) return values.map(() => null);
  try {
    const output = codec('unprotect', values);
    if (!Array.isArray(output) || output.length !== values.length) throw new Error();
    return output.map(value => typeof value === 'string' && value.length ? value : null);
  } catch {
    // The Windows codec handles individual values in one invocation.
    // For injected codecs that reject a whole batch, isolate bad values.
    if (codec === windowsCodec || values.length === 1) return values.map(() => null);
    const middle = values.length >>> 1;
    return [...unprotectAvailable(codec, values.slice(0, middle)), ...unprotectAvailable(codec, values.slice(middle))];
  }
}

function decrypt(data, codec) {
  const cache = codec === windowsCodec ? windowsCache : codecs.get(codec) || new Map();
  if (codec !== windowsCodec) codecs.set(codec, cache);
  const reusable = new Map(), missing = new Map();
  for (const [row, key] of secretFields(data)) {
    const value = row[key];
    if (!isRecord(value) || codec.plain) continue;
    if (value.type !== SECRET_TYPE || typeof value.value !== 'string' || !value.value) continue;
    if (cache.has(value.value)) {
      row[key] = cache.get(value.value);
      reusable.set(row[key], value);
      continue;
    }
    if (!missing.has(value.value)) missing.set(value.value, []);
    missing.get(value.value).push([row, key, value]);
  }
  const results = unprotectAvailable(codec, [...missing.keys()]);
  let index = 0;
  for (const [ciphertext, fields] of missing) {
    const secret = results[index++];
    if (!secret) continue;
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(ciphertext, secret);
    for (const [row, key, original] of fields) { row[key] = secret; reusable.set(secret, original); }
  }
  // Existing opaque records can pass through an unrelated write (including a
  // deep clone in Connections). Never accept newly supplied envelope objects.
  const opaque = new Set(secretFields(data).map(([row,key]) => row[key]).filter(isRecord).map(value => JSON.stringify(value)));
  return { reusable, opaque };
}

function normalizeLegacyProviderKeys(data) {
  const slots = Array.isArray(data.known) ? data.known : [];
  for (const row of data.providers) {
    if (!isRecord(row) || row.keySource) continue;
    const matching = slots.find((slot) => isRecord(slot) && slot.provider === row.provider);
    if (isRecord(row.key) || isRecord(matching?.key)) continue;
    // Old inherited profiles copied the provider slot into the profile. Where
    // the copy still matches, convert it to a reference. Preserve unlike keys
    // since they may have been explicitly entered for this specific profile.
    if (!row.key || (matching?.key && matching.key === row.key)) {
      row.keySource = 'provider';
      delete row.key;
    } else {
      row.keySource = 'profile';
    }
  }
}

function protect(data, codec, { reusable, opaque }) {
  if (codec.plain) {
    for (const [row, key] of secretFields(data)) {
      const value = row[key];
      if (value === undefined || value === null || value === '') { delete row[key]; continue; }
      if (isRecord(value) && opaque.has(JSON.stringify(value))) continue;
      if (typeof value !== 'string') throw new Error(SECRET_ERROR);
    }
    return;
  }
  const missing = new Map();
  for (const [row, key] of secretFields(data)) {
    const value = row[key];
    if (value === undefined || value === null || value === '') { delete row[key]; continue; }
    if (isRecord(value) && opaque.has(JSON.stringify(value))) continue;
    if (typeof value !== 'string') throw new Error(SECRET_ERROR);
    if (reusable.has(value)) { row[key] = reusable.get(value); continue; }
    if (!missing.has(value)) missing.set(value, []);
    missing.get(value).push([row, key]);
  }
  if (missing.size) {
    const values = runCodec(codec, 'protect', [...missing.keys()]);
    let index = 0;
    for (const fields of missing.values()) {
      const value = { type: SECRET_TYPE, value: values[index++] };
      for (const [row, key] of fields) row[key] = value;
    }
  }
}

function atomicWrite(file, data) {
  const temporary = file + '.tmp-' + randomUUID();
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    // Never replace an atomic rename with a possibly partial copy.
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* moved or unavailable */ }
  }
}

function updateSettings(file, change, { secretCodec } = {}) {
  const codec = secretCodec || defaultCodec();
  if (!file) throw new Error('No settings file path is available.');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // No data lives in this database. SQLite supplies a crash-safe process lock
  // even if the Electron or gateway process is killed partway through saving.
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file + '.lock.sqlite');
  try {
    db.exec('PRAGMA busy_timeout=6000; BEGIN IMMEDIATE;');
    const data = readRaw(file);
    const secrets = decrypt(data, codec);
    normalizeLegacyProviderKeys(data);
    const result = change(data);
    protect(data, codec, secrets);
    atomicWrite(file, data);
    db.exec('COMMIT;');
    return result;
  } finally {
    db.close();
  }
}

function readSettings(file, options = {}) {
  const codec = options.secretCodec || defaultCodec();
  const data = readRaw(file);
  // Public mode: migrate legacy plaintext on first access in an actual
  // Windows install, or when an explicit codec is injected in a unit test.
  // Never save plaintext if protection fails. Personal mode (plain codec)
  // never migrates. Legacy non-Windows fixtures can still be read.
  if (!codec.plain && secretFields(data).some(([row, key]) => typeof row[key] === 'string' && row[key]) && (process.platform === 'win32' || options.secretCodec)) {
    return decodedView(updateSettings(file, (current) => structuredClone(current), options));
  }
  decrypt(data, codec);
  normalizeLegacyProviderKeys(data);
  return decodedView(data);
}

module.exports = { readSettings, updateSettings, isSecretUnavailable, plainCodec, resolveAppMode, defaultCodec };
