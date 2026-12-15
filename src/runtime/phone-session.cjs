'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { isSecretUnavailable } = require('./settings-store.cjs');
const cookieName = 'ramo_phone_session';
const maxAge = 60 * 60 * 24 * 7;

function equal(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function phoneCode(readConfig, env = process.env) {
  const override = String(env.RAMO_WEB_TOKEN || '').trim();
  if (override) return override;
  const settings = readConfig().webPhone;
  if (isSecretUnavailable(settings, 'token') || (settings?.token != null && typeof settings.token !== 'string')) {
    throw new Error('The saved phone access code is unavailable. Check Connections on your PC.');
  }
  return String(settings?.token || '').trim();
}

function createPhoneSessions({ now = Date.now, key = randomBytes(32), readCode } = {}) {
  const sign = (code, expiry) => createHmac('sha256', key).update(expiry + ':' + code).digest('base64url');
  const cookieValue = header => String(header || '').split(';').map(row => row.trim())
    .find(row => row.startsWith(cookieName + '='))?.split('=')[1];
  const streams = new Set();
  let currentCode;
  let failures = [];

  function revoke() {
    // Changing a code back later must not revive an earlier session.
    key = randomBytes(32);
    for (const stream of streams) stream.expire();
  }

  function refresh() {
    let code;
    try { code = readCode(); }
    catch (error) {
      currentCode = undefined;
      revoke();
      throw error; // Unreadable settings are never the optional no-code mode.
    }
    if (currentCode !== undefined && code !== currentCode) revoke();
    currentCode = code;
    return code;
  }

  function expires(code, header) {
    if (!code) return Infinity;
    const [expiry, signature, ...extra] = (cookieValue(header) || '').split('.');
    return !extra.length && /^\d+$/.test(expiry) && Number(expiry) > now() && equal(signature, sign(code, expiry))
      ? Number(expiry) : 0;
  }

  function authorizedUntil(req) {
    const code = refresh();
    if (!code || equal(req.headers?.authorization, 'Bearer ' + code)) return Infinity;
    return expires(code, req.headers?.cookie);
  }

  // Long-lived event streams and browser sockets need their own expiry,
  // even if the phone makes no further requests. Desktop sockets are not
  // phone sessions, and never share their lifetime or credential checks.
  function track(req, close) {
    if (!req.phone) return () => {};
    let until;
    try { until = authorizedUntil(req); } catch { until = 0; }
    if (!until) { close(); return () => {}; }
    let timer;
    const release = () => { clearTimeout(timer); streams.delete(stream); };
    const stream = {
      cookie: cookieValue(req.headers?.cookie),
      expire() {
        release();
        try { close(); } catch { /* already closed */ }
      },
    };
    streams.add(stream);
    if (Number.isFinite(until)) {
      timer = setTimeout(stream.expire, Math.max(0, until - now()));
      timer.unref?.();
    }
    return release;
  }

  return {
    refresh, revoke, track,
    authorized: req => !!authorizedUntil(req),
    rateLimited() {
      failures = failures.filter(at => at > now() - 60_000);
      return failures.length >= 10;
    },
    accepts(expected, supplied) {
      const ok = equal(expected, supplied);
      if (!ok) failures.push(now());
      return ok;
    },
    cookie(code, secure) {
      const expiry = String(now() + maxAge * 1000);
      return cookieName + '=' + expiry + '.' + sign(code, expiry) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + (secure ? '; Secure' : '');
    },
    clear(secure, header) {
      const cookie = cookieValue(header);
      if (cookie) for (const stream of streams) if (stream.cookie === cookie) stream.expire();
      return cookieName + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (secure ? '; Secure' : '');
    },
    allows: (code, header) => !!expires(code, header),
  };
}

function samePhoneOrigin(req) {
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false;
  if (!req.headers?.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; }
  catch { return false; }
}

module.exports = { createPhoneSessions, phoneCode, equal, samePhoneOrigin };
