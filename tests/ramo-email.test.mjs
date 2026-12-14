import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createEmailHost, parseRawMessage, loadEmailConfig, NativeImapClient, createNativeSmtpTransport } = require('../src/runtime/email-host.cjs');

const RAW_MULTIPART = [
  'From: Sender <sender@example.com>',
  'To: you@example.com',
  'Subject: =?UTF-8?Q?Hello_World?=',
  'Date: Fri, 04 Dec 2026 10:00:00 +0000',
  'Message-ID: <m1@example.com>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="BOUND"',
  '',
  '--BOUND',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('Hello plain body.', 'utf8').toString('base64'),
  '--BOUND--',
  '',
].join('\r\n');

const MESSAGES = [
  {
    uid: 11, flags: ['\\Seen'], labels: ['INBOX'],
    envelope: {
      subject: 'First', messageId: '<m1@example.com>', inReplyTo: '', references: [],
      from: [{ name: 'Sender', address: 'sender@example.com' }],
      to: [{ name: '', address: 'you@example.com' }],
      date: new Date('2026-12-04T10:00:00Z'),
    },
    source: RAW_MULTIPART,
  },
  {
    uid: 12, flags: [], labels: ['INBOX', 'Work'],
    envelope: {
      subject: 'Re: First', messageId: '<m2@example.com>', inReplyTo: '<m1@example.com>', references: ['<m1@example.com>'],
      from: [{ name: '', address: 'other@example.com' }],
      to: [{ name: '', address: 'you@example.com' }],
      date: new Date('2026-12-04T11:00:00Z'),
    },
    source: RAW_MULTIPART,
  },
];

function fakeImapFactory(record) {
  return () => ({
    async connect() { record.connected = true; },
    async logout() { record.loggedOut = true; },
    async list() {
      return [
        { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
        { path: '[Gmail]/Sent', name: 'Sent', specialUse: '\\Sent' },
      ];
    },
    async getMailboxLock() { return { release() {} }; },
    async search(query) {
      record.lastQuery = query;
      let rows = MESSAGES;
      if (query?.subject) rows = rows.filter((m) => m.envelope.subject.includes(query.subject));
      if (query?.seen === false) rows = rows.filter((m) => !m.flags.includes('\\Seen'));
      return rows.map((m) => m.uid);
    },
    async *fetch(uids) {
      for (const uid of uids) {
        const row = MESSAGES.find((m) => m.uid === uid);
        if (row) yield row;
      }
    },
    async fetchOne(uid) {
      return MESSAGES.find((m) => m.uid === uid) || false;
    },
  });
}

function fakeSmtpFactory(record) {
  return () => ({
    async sendMail(message) {
      record.sent = message;
      return { messageId: '<fake-1@example.com>', response: '250 2.0.0 OK' };
    },
  });
}

function tempConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-email-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'api-providers.json');
  fs.writeFileSync(file, JSON.stringify({
    email: {
      defaultAccount: 'you@example.com',
      accounts: { 'you@example.com': { password: 'test-app-password', savedAt: 1 } },
    },
  }));
  return file;
}

test('email list maps envelopes, labels, unread state and thread ids', async (t) => {
  const record = {};
  const host = createEmailHost({ configPath: tempConfig(t), imapFactory: fakeImapFactory(record) });
  const out = await host.runTool('list', { limit: 10 });
  assert.equal(out.ok, true);
  assert.equal(out.count, 2);
  assert.equal(out.messages[0].uid, 12);
  assert.equal(out.messages[0].unread, true);
  assert.equal(out.messages[0].threadId, '<m1@example.com>');
  assert.deepEqual(out.messages[0].labels, ['INBOX', 'Work']);
  assert.equal(out.messages[1].unread, false);
  assert.equal(record.connected, true);
  assert.equal(record.loggedOut, true);
});

test('email search passes a structured query to IMAP search', async (t) => {
  const record = {};
  const host = createEmailHost({ configPath: tempConfig(t), imapFactory: fakeImapFactory(record) });
  const out = await host.runTool('search', { subject: 'First', limit: 5 });
  assert.deepEqual(record.lastQuery, { subject: 'First' });
  assert.equal(out.count, 2);
});

test('email read parses headers and decodes the plain-text MIME part', async (t) => {
  const host = createEmailHost({ configPath: tempConfig(t), imapFactory: fakeImapFactory({}) });
  const out = await host.runTool('read', { uid: 11 });
  assert.equal(out.headers.subject, 'Hello World');
  assert.equal(out.headers.messageId, '<m1@example.com>');
  assert.equal(out.text, 'Hello plain body.');
});

test('parseRawMessage decodes quoted-printable bodies', () => {
  const raw = 'Subject: QP\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nHello=20QP=21';
  const parsed = parseRawMessage(raw);
  assert.equal(parsed.headers.subject, 'QP');
  assert.equal(parsed.text, 'Hello QP!');
});

test('email send uses the configured default account', async (t) => {
  const record = {};
  const host = createEmailHost({ configPath: tempConfig(t), smtpFactory: fakeSmtpFactory(record) });
  const out = await host.runTool('send', { to: 'someone@example.com', subject: 'Hi', text: 'Body text' });
  assert.equal(out.ok, true);
  assert.equal(out.messageId, '<fake-1@example.com>');
  assert.equal(record.sent.from, 'Ramo <you@example.com>');
  assert.equal(record.sent.to, 'someone@example.com');
  assert.equal(record.sent.subject, 'Hi');
});

test('email labels lists mailboxes', async (t) => {
  const host = createEmailHost({ configPath: tempConfig(t), imapFactory: fakeImapFactory({}) });
  const out = await host.runTool('labels', {});
  assert.equal(out.mailboxes.length, 2);
  assert.equal(out.mailboxes[1].path, '[Gmail]/Sent');
});

test('email host refuses to run without a configured account', async () => {
  const host = createEmailHost({ configPath: path.join(os.tmpdir(), 'ramo-email-missing-config.json'), imapFactory: fakeImapFactory({}) });
  await assert.rejects(() => host.runTool('list', {}), /not configured/i);
});

function canonicalConfig(t, appPassword) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-email-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'api-providers.json');
  fs.writeFileSync(file, JSON.stringify({
    email: { account: 'you@example.com', appPassword },
  }));
  return file;
}

test('email status reports unconfigured state without connecting and mentions where the password goes', async () => {
  let factoryCalled = false;
  const host = createEmailHost({
    configPath: path.join(os.tmpdir(), 'ramo-email-missing-config.json'),
    imapFactory: () => { factoryCalled = true; return fakeImapFactory({})(); },
  });
  const out = await host.runTool('status', {});
  assert.equal(out.configured, false);
  assert.equal(out.hasAppPassword, false);
  assert.equal(out.account, '');
  assert.match(out.problem, /app password/i);
  assert.equal(factoryCalled, false);
});

test('email status reports configured state and never exposes the app password', async (t) => {
  const host = createEmailHost({ configPath: canonicalConfig(t, 'test-app-password') });
  const out = await host.runTool('status', {});
  assert.equal(out.configured, true);
  assert.equal(out.hasAppPassword, true);
  assert.equal(out.account, 'you@example.com');
  assert.equal(JSON.stringify(out).includes('test-app-password'), false);
});

test('legacy defaultAccount/accounts config shape still loads', async (t) => {
  const host = createEmailHost({ configPath: tempConfig(t) });
  const out = await host.runTool('status', {});
  assert.equal(out.configured, true);
});

test('empty app password is reported as not configured with the config location', async (t) => {
  const host = createEmailHost({ configPath: canonicalConfig(t, ''), imapFactory: fakeImapFactory({}) });
  const status = await host.runTool('status', {});
  assert.equal(status.configured, false);
  await assert.rejects(() => host.runTool('list', {}), /app password/i);
});

test('invalid JSON config is a clear invalid-config error with no values echoed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramo-email-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'api-providers.json');
  fs.writeFileSync(file, '{not json secret-content');
  const host = createEmailHost({ configPath: file, imapFactory: fakeImapFactory({}) });
  const status = await host.runTool('status', {});
  assert.equal(status.configured, false);
  assert.match(status.problem, /not valid JSON/);
  assert.equal(status.problem.includes('secret-content'), false);
  await assert.rejects(() => host.runTool('list', {}), /invalid/i);
});

test('app password whitespace is stripped before it reaches the IMAP factory', async (t) => {
  const record = {};
  const host = createEmailHost({
    configPath: canonicalConfig(t, 'test app password'),
    imapFactory: (creds) => { record.creds = creds; return fakeImapFactory({})(); },
  });
  await host.runTool('list', {});
  assert.equal(record.creds.user, 'you@example.com');
  assert.equal(record.creds.password, 'testapppassword');
});

test('environment variables are not a credential source (single config place)', async (t) => {
  process.env.RAMO_EMAIL_ADDRESS = 'you@example.com';
  process.env.RAMO_EMAIL_PASSWORD = 'env-secret-should-not-be-used';
  t.after(() => { delete process.env.RAMO_EMAIL_ADDRESS; delete process.env.RAMO_EMAIL_PASSWORD; });
  const host = createEmailHost({ configPath: path.join(os.tmpdir(), 'ramo-email-missing-config.json'), imapFactory: fakeImapFactory({}) });
  await assert.rejects(() => host.runTool('list', {}), /not configured/i);
  assert.throws(() => loadEmailConfig(path.join(os.tmpdir(), 'ramo-email-missing-config.json')), /not configured/i);
});

test('email send validation rejects header injection and bad recipients before SMTP', async (t) => {
  let smtpCalled = false;
  const host = createEmailHost({
    configPath: canonicalConfig(t, 'test-app-password'),
    smtpFactory: () => { smtpCalled = true; return fakeSmtpFactory({})(); },
  });
  await assert.rejects(() => host.runTool('send', { to: 'someone@example.com', subject: 'bad\nsubject', text: 'x' }), /line breaks/);
  await assert.rejects(() => host.runTool('send', { to: 'not-an-address', subject: 'Hi', text: 'x' }), /valid email address/);
  assert.equal(smtpCalled, false);
});

test('email search and read validate arguments before connecting', async (t) => {
  let imapCalled = false;
  const host = createEmailHost({
    configPath: canonicalConfig(t, 'test-app-password'),
    imapFactory: () => { imapCalled = true; return fakeImapFactory({})(); },
  });
  await assert.rejects(() => host.runTool('search', { since: 'not-a-date' }), /valid date/);
  await assert.rejects(() => host.runTool('read', { uid: 1.5 }), /positive message uid/);
  assert.equal(imapCalled, false);
});

test('parseRawMessage decodes base64 encoded-word subjects', () => {
  const parsed = parseRawMessage('Subject: =?UTF-8?B?SGVsbG8gV29ybGQ=?=\r\n\r\nbody');
  assert.equal(parsed.headers.subject, 'Hello World');
});

/* --- Native transports against local fake IMAP/SMTP servers (no live account) --- */

function startFakeImap(t, opts = {}) {
  const seen = { loginLine: null };
  const sockets = new Set();
  const headerBlock = [
    'From: Sender <sender@example.com>',
    'To: you@example.com',
    'Subject: =?UTF-8?Q?Hello_World?=',
    'Date: Fri, 04 Dec 2026 10:00:00 +0000',
    'Message-ID: <m1@example.com>',
    '',
    '',
  ].join('\r\n');
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('* OK IMAP ready\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const tag = line.split(' ')[0];
        if (line.includes(' LOGIN ')) {
          seen.loginLine = line;
          socket.write(opts.rejectLogin ? `${tag} NO Invalid credentials\r\n` : `${tag} OK Logged in\r\n`);
        } else if (line.includes(' SELECT ')) {
          socket.write(`* 2 EXISTS\r\n* 1 RECENT\r\n${tag} OK [READ-WRITE] Selected\r\n`);
        } else if (line.includes('UID SEARCH')) {
          socket.write(`* SEARCH 11 12\r\n${tag} OK Search complete\r\n`);
        } else if (line.includes(' LIST ')) {
          socket.write('* LIST (\\HasNoChildren \\Inbox) "." INBOX\r\n* LIST (\\HasNoChildren \\Sent) "." "[Gmail]/Sent"\r\n' + `${tag} OK List complete\r\n`);
        } else if (line.includes('UID FETCH')) {
          const uid = Number(line.split(/\s+/)[3]);
          if (line.includes('BODY.PEEK[]')) {
            const raw = Buffer.from(RAW_MULTIPART, 'utf8');
            socket.write(`* ${uid} FETCH (UID ${uid} FLAGS (\\Seen) X-GM-LABELS (\\Important Work) BODY[] {${raw.length}}\r\n`, 'utf8');
            socket.write(raw);
            socket.write(`)\r\n${tag} OK Fetch complete\r\n`);
          } else {
            const head = Buffer.from(headerBlock, 'utf8');
            const flags = uid === 12 ? '' : '\\Seen';
            socket.write(`* ${uid} FETCH (UID ${uid} FLAGS (${flags}) X-GM-LABELS (\\Important) BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES)] {${head.length}}\r\n`, 'utf8');
            socket.write(head);
            socket.write(`)\r\n${tag} OK Fetch complete\r\n`);
          }
        } else if (line.includes(' LOGOUT')) {
          socket.write(`* BYE Logging out\r\n${tag} OK Logout complete\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} OK\r\n`);
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
      resolve({ port: server.address().port, seen });
    });
  });
}

const nativeImapFactory = (port) => (creds) => new NativeImapClient({
  host: '127.0.0.1', port, secure: false, user: creds.user, pass: creds.password, timeoutMs: 5000,
  connectImpl: (o) => net.connect(o.port, o.host),
});

test('native IMAP client lists, searches and reads against a local fake server', async (t) => {
  const { port, seen } = await startFakeImap(t);
  const host = createEmailHost({ configPath: canonicalConfig(t, 'test app password'), imapFactory: nativeImapFactory(port) });

  const list = await host.runTool('list', { limit: 10 });
  assert.equal(list.count, 2);
  assert.equal(list.messages[0].uid, 12);
  assert.equal(list.messages[0].subject, 'Hello World');
  assert.equal(list.messages[0].unread, true);
  assert.deepEqual(list.messages[0].labels, ['\\Important']);
  assert.match(seen.loginLine, /"testapppassword"/);

  const read = await host.runTool('read', { uid: 11 });
  assert.equal(read.headers.subject, 'Hello World');
  assert.equal(read.text, 'Hello plain body.');

  const labels = await host.runTool('labels', {});
  assert.equal(labels.mailboxes.length, 2);
  assert.equal(labels.mailboxes[1].path, '[Gmail]/Sent');
  assert.equal(labels.mailboxes[0].specialUse, '\\Inbox');
});

test('native IMAP login failure surfaces a clean error without the password', async (t) => {
  const { port } = await startFakeImap(t, { rejectLogin: true });
  const host = createEmailHost({ configPath: canonicalConfig(t, 'test-app-password'), imapFactory: nativeImapFactory(port) });
  await assert.rejects(
    () => host.runTool('list', {}),
    (error) => /IMAP command failed/.test(error.message) && !error.message.includes('test-app-password'),
  );
});

function startFakeSmtp(t) {
  const seen = { commands: [], authUserB64: null, authPassB64: null, dataRaw: null };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 fake ESMTP\r\n');
    let buffer = '';
    let state = 'cmd';
    let dataLines = [];
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (state === 'data') {
          if (line === '.') { seen.dataRaw = dataLines.join('\n'); dataLines = []; state = 'cmd'; socket.write('250 2.0.0 OK queue123\r\n'); }
          else dataLines.push(line);
          continue;
        }
        if (state === 'authUser') { seen.authUserB64 = line.trim(); state = 'authPass'; socket.write('334 UGFzc3dvcmQ6\r\n'); continue; }
        if (state === 'authPass') { seen.authPassB64 = line.trim(); state = 'cmd'; socket.write('235 2.7.0 Authentication successful\r\n'); continue; }
        seen.commands.push(line);
        if (line.startsWith('EHLO')) socket.write('250-fake\r\n250 AUTH LOGIN\r\n');
        else if (line.startsWith('AUTH LOGIN')) { state = 'authUser'; socket.write('334 VXNlcm5hbWU6\r\n'); }
        else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) socket.write('250 2.1.0 OK\r\n');
        else if (line === 'DATA') { state = 'data'; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (line === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
      resolve({ port: server.address().port, seen });
    });
  });
}

test('native SMTP transport authenticates and sends against a local fake server', async (t) => {
  const { port, seen } = await startFakeSmtp(t);
  const host = createEmailHost({
    configPath: canonicalConfig(t, 'test-app-password'),
    smtpFactory: (creds) => createNativeSmtpTransport(creds, {
      host: '127.0.0.1', port, secure: false, requireTls: false, timeoutMs: 5000,
      connectImpl: (o) => net.connect(o.port, o.host),
    }),
  });
  const text = 'Line one\n.hidden line\nLine three';
  const out = await host.runTool('send', { to: 'someone@example.com', subject: 'Hi there', text });
  assert.equal(out.ok, true);
  assert.match(out.messageId, /@[^@>]+>$/);
  assert.equal(Buffer.from(seen.authUserB64, 'base64').toString('utf8'), 'you@example.com');
  assert.equal(Buffer.from(seen.authPassB64, 'base64').toString('utf8'), 'test-app-password');
  assert.match(seen.commands.join('\n'), /MAIL FROM:<[^>]+>/);
  assert.match(seen.dataRaw, /Subject: Hi there/);
  const bodyB64 = seen.dataRaw.split('\n\n')[1].replace(/\s+/g, '');
  assert.equal(Buffer.from(bodyB64, 'base64').toString('utf8'), text);
});

test('native SMTP transport refuses plaintext auth when STARTTLS is unavailable', async (t) => {
  const { port, seen } = await startFakeSmtp(t);
  const transport = createNativeSmtpTransport({ user: 'you@example.com', password: 'test-app-password' }, {
    host: '127.0.0.1', port, secure: false, requireTls: true, timeoutMs: 5000,
    connectImpl: (o) => net.connect(o.port, o.host),
  });
  await assert.rejects(
    () => transport.sendMail({ from: 'Ramo <you@example.com>', to: 'someone@example.com', subject: 'Hi', text: 'x' }),
    /STARTTLS/,
  );
  assert.equal(seen.authPassB64, null);
});
