'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const cookieName = 'ramo_phone_session';
const maxAge = 60 * 60 * 24 * 7;

function equal(left, right) {
  if (!left || !right) return false;
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function createPhoneSessions({ now = Date.now, key = randomBytes(32) } = {}) {
  const sign = (code, expiry) => createHmac('sha256', key).update(expiry + ':' + code).digest('base64url');
  let failures = [];
  return {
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
    clear(secure) {
      return cookieName + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (secure ? '; Secure' : '');
    },
    allows(code, header) {
      if (!code) return true;
      const encoded = String(header || '').split(';').map(row => row.trim()).find(row => row.startsWith(cookieName + '='))?.split('=')[1];
      const [expiry, signature, ...extra] = (encoded || '').split('.');
      return !extra.length && /^\d+$/.test(expiry) && Number(expiry) > now() && equal(signature, sign(code, expiry));
    },
  };
}

function samePhoneOrigin(req) {
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false;
  if (!req.headers?.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; }
  catch { return false; }
}

module.exports = { createPhoneSessions, equal, samePhoneOrigin };
