// Build the production renderer first: npm exec -- vite build
// Then run with RAMO_DESKTOP_UI_CHROMIUM set to a Chromium executable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

const executablePath = process.env.RAMO_DESKTOP_UI_CHROMIUM;
const assets = new Map([
  ['/', ['../src/presentation/index.html', 'text/html']],
  ['/renderer.js', ['../app/renderer.js', 'text/javascript']],
  ['/ui.css', ['../app/ui.css', 'text/css']],
  ['/ramo-studio.css', ['../src/presentation/ramo-studio.css', 'text/css']],
  ['/ramo-desktop-pages.css', ['../src/presentation/ramo-desktop-pages.css', 'text/css']],
  ['/memory.css', ['../src/presentation/memory.css', 'text/css']],
  ['/startup.css', ['../src/native/startup.css', 'text/css']],
  ['/start-workspace.js', ['../src/native/start-workspace.js', 'text/javascript']],
]);
const fakePort = 11434;
const model = 'ollama:qwen3.5:9b';
const now = Date.now();
const saved = [{ role: 'user', text: 'Which model are you?', at: now - 10 },
  { role: 'assistant', text: 'Ramo', stopReason: 'stop', at: now - 9 },
  { role: 'user', text: 'Tell me a story', at: now - 5 },
  { role: 'assistant', text: 'Once upon', stopReason: 'length', at: now - 4 }];
const chats = [{ id: 'main', sessionId: 'main-fixture', title: 'A test chat', updated: now, model },
  ...Array.from({ length: 75 }, (_, i) => ({ id: 'fixture-' + i, sessionId: 'fixture-session-' + i, title: 'Prior conversation ' + i, updated: now - i }))];

function checkInViewport(node, boundary, assertPadding = 8) {
  assert.ok(node && node.y >= 0, 'control has a visible top edge');
  assert.ok(node.y + node.height <= boundary - assertPadding, `bottom at ${node.y + node.height}, need ${assertPadding}px clearance from ${boundary}`);
}
function contrast(a, b) {
  function luminosity([r, g, b]) {
    return [r, g, b].map(n => n / 255).map(n => n <= 0.04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  }
  const l = luminosity(a), r = luminosity(b);
  return (Math.max(l, r) + .05) / (Math.min(l, r) + .05);
}
test('production desktop chat keeps controls in the work area and distinguishes GPU samples and partial replies', { skip: !executablePath, timeout: 60_000 }, async () => {
  const server = createServer(async (req, res) => {
    const entry = assets.get(req.url);
    if (entry) {
      try {
        const data = await readFile(new URL(entry[0], import.meta.url));
        res.writeHead(200, { 'Content-Type': entry[1] });
        return res.end(data);
      } catch { /* absent nonessential assets */ }
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath });
    const configurations = [
      { width: 1920, height: 1200, available: 1152, scale: 1 },
      { width: 1536, height: 960, available: 912, scale: 1.25 },
      { width: 1280, height: 800, available: 752, scale: 1.5 },
      { width: 1100, height: 750, available: 1000, scale: 1 },
      { width: 790, height: 430, available: 1000, scale: 1.25 },
    ];
    for (const config of configurations) {
      const { width, height, available, scale } = config;
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await page.clock.install();
      await page.addInitScript(({ available, height, fakePort, chats, saved, model, now }) => {
        window.testAvailableHeight = available;
        Object.defineProperty(screen, 'availHeight', { get: () => window.testAvailableHeight });
        Object.defineProperty(screen, 'height', { get: () => Math.max(height, available) });
        window.testCore = { gpu: { available: true, name: 'Test NVIDIA GPU', utilization: 0, memoryUsed: 6144, memoryTotal: 8192, temperature: 40, checkedAt: now }, models: [{ id: model, label: 'Qwen3.5 9B', ready: true }], task: null, queued: 0 };
        const blank = () => {};
        window.ramoDesktop = {
          work: { onEvent: () => blank, request: async method => method === 'coreStatus' ? window.testCore : null },
          chats: { read: async () => ({
            chats, sessions: [{ sessionId: 'main-fixture', messages: saved },
              ...chats.slice(1).map(({ sessionId, title }) => ({ sessionId, messages: [{ role: 'user', text: title, at: now }] }))],
          }), mirror: blank },
          setup: { get: async () => ({ complete: true, ollamaPort: fakePort, tiers: { fast: model } }) },
          apiProviders: { list: async () => [], knownStatus: async () => [] },
          ollamaModels: async () => ({ online: true, installed: true, port: fakePort, models: [{ name: 'qwen3.5:9b' }] }),
          pet: { onChanged: blank, getState: async () => ({ active: false }) },
        };
      }, { available, height, fakePort, chats, saved, model, now });
      await page.goto(origin);
      await page.getByText('Which model are you?', { exact: true }).waitFor();
      const composer = page.locator('#ramo-composer-v180');
      const settings = page.getByRole('button', { name: 'Settings', exact: true });
      checkInViewport(await composer.boundingBox(), Math.min(height, available));
      if (width <= 900) await page.getByRole('button', { name: 'Toggle navigation' }).click();
      await settings.waitFor();
      // Even after keyboard scrolling through a long history the footer is separate.
      const scroll = page.getByRole('region', { name: 'Chat navigation and history' });
      await scroll.focus();
      assert.ok(await scroll.evaluate(el => el.scrollHeight > el.clientHeight), 'synthetic history is long enough to scroll');
      await page.keyboard.press('PageDown');
      await page.waitForFunction(() => document.querySelector('.oc-sidebar-scroll').scrollTop > 0);
      checkInViewport(await settings.boundingBox(), Math.min(height, available));
      if (width <= 900) { await page.keyboard.press('Escape'); await page.clock.runFor(200); }
      await page.locator('input[type=file]').first().setInputFiles({
        name: 'unsupported.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('fixture')
      });
      const notice = page.getByText('That file type is not supported', { exact: false });
      await notice.waitFor();
      checkInViewport(await notice.boundingBox(), Math.min(height, available));

      if (scale === 1 && width === 1920) {
        const upload = page.locator('input[type=file]').first();
        const attach = (name, mimeType, data) => upload.setInputFiles({ name, mimeType, buffer: Buffer.from(data) });
        const textAttachment = page.locator('.oc-attached-text');
        const photo = { name: 'note.png', mimeType: 'image/png', buffer: Buffer.from('synthetic bytes are never decoded for a rejected batch') };
        const textFile = { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic note') };
        await upload.setInputFiles([photo, textFile]);
        await page.getByText('Choose one attachment type at a time. No files were attached.').waitFor();
        assert.equal(await textAttachment.count(), 0);
        assert.equal(await page.locator('.oc-image-preview').count(), 0);
        await attach('drawing.svg', 'image/svg+xml', '<svg/>');
        await textAttachment.getByText('drawing.svg').waitFor();
        assert.equal(await page.locator('.oc-image-preview').count(), 0);
        const draft = page.getByRole('textbox', { name: 'Ask Ramo' });
        await draft.fill('Desktop attachment draft');
        await page.reload();
        await textAttachment.getByText('drawing.svg').waitFor();
        assert.equal(await draft.inputValue(), 'Desktop attachment draft');
        await page.getByRole('button', { name: /^Prior conversation 0 / }).click();
        assert.equal(await textAttachment.count(), 0);
        await page.locator('[data-chat-id=main]').click();
        await textAttachment.getByText('drawing.svg').waitFor();
        await page.getByRole('button', { name: 'Remove attached text' }).click();
        await page.reload();
        await page.getByText('Which model are you?', { exact: true }).waitFor();
        assert.equal(await textAttachment.count(), 0, 'a removed attachment does not resurrect after reload');

        await page.getByRole('button', { name: /New chat/i }).click();
        await attach('notes.txt', 'text/plain', 'virtual draft fixture');
        await textAttachment.getByText('notes.txt').waitFor();
        // The virtual UI is opened explicitly again after reload, as for its text draft.
        await page.reload();
        await page.getByText('Which model are you?', { exact: true }).waitFor();
        assert.equal(await textAttachment.count(), 0, 'new-chat attachment must not enter the existing chat');
        await page.getByRole('button', { name: /New chat/i }).click();
        await textAttachment.getByText('notes.txt').waitFor();
        await page.getByRole('button', { name: 'Remove attached text' }).click();
        await page.reload();
        await page.getByText('Which model are you?', { exact: true }).waitFor();
        await page.getByRole('button', { name: /New chat/i }).click();
        assert.equal(await textAttachment.count(), 0, 'a deleted virtual draft stays removed');
        const hud = page.locator('#ramo-core-layer');
        await hud.locator('.oc-core-gpu-vram-arc').waitFor();
        assert.match(await hud.innerText(), /6\.0 \/ 8\.0 GB/);
        assert.match(await hud.innerText(), /All apps/);
        assert.equal(await hud.locator('.oc-core-gpu-vram-arc path').count(), 2);
        assert.match(await hud.locator('.oc-core-gpu-load').innerText(), /^0%/);
        assert.equal(await page.locator('#ramo-inline-core').count(), 0);
        await page.evaluate(() => { window.testCore.gpu.memoryUsed = null; });
        await page.clock.runFor(4100);
        assert.equal(await hud.locator('.oc-core-gpu-vram-arc').count(), 0);
        assert.match(await hud.locator('.oc-core-gpu-vram').innerText(), /^—/);
        await page.evaluate(() => {
          window.testCore.gpu.checkedAt = Date.now() - 60000;
          window.testCore.task = { title: 'Remote test', model: 'api:example', status: 'running' };
          window.testCore.models.push({ id: 'api:example', label: 'Example', ready: true, kind: 'api' });
        });
        await page.clock.runFor(4100);
        await hud.getByText('GPU sample expired', { exact: false }).waitFor();
        assert.match(await hud.locator('.ramo-classic-model').innerText(), /Task model Example · Cloud/);
        assert.equal(await hud.locator('.oc-core-gpu-meter').count(), 0);
        const refreshed = await page.evaluate(() => {
          const checkedAt = Date.now();
          Object.assign(window.testCore.gpu, { checkedAt, memoryUsed: 6144 });
          window.testCore.task = null;
          return checkedAt;
        });
        await page.clock.runFor(4100);

        await page.locator('[data-chat-id=main]').click();
        await page.getByText('Which model are you?', { exact: true }).waitFor();

        const core = page.getByRole('button', { name: /^Core · Ready/ });
        await core.waitFor();
        assert.equal(await core.textContent(), 'Ready');
        await core.click();
        const memory = page.getByRole('region', { name: 'Ramo Core' }).getByText('6.0 / 8.0 GB');
        await memory.waitFor();
        await page.evaluate(() => { window.testCore.gpu.memoryUsed = 128; window.testCore.gpu.checkedAt += 4000; });
        await page.clock.runFor(4500);
        await page.getByText('0.1 / 8.0 GB').waitFor();
        assert.equal(await core.textContent(), 'Ready');
        assert.equal(await page.locator('.ramo-core-sample time').getAttribute('datetime'), new Date(refreshed + 4000).toISOString());
        await page.evaluate(() => { window.testCore.task = { title: 'A test question', model: 'ollama:qwen3.5:9b', status: 'running' }; });
        await page.clock.runFor(4100);
        await page.getByRole('button', { name: 'Core · Working · Qwen3.5 9B' }).waitFor();
        assert.equal(await page.getByText('Stopped at the model’s output limit.', { exact: true }).count(), 1);
        const completed = page.getByRole('article', { name: 'Ramo’s reply' }).first();
        assert.equal(await completed.locator('.oc-response-body').innerText(), 'Ramo');
        // OS work area can change without a viewport resize. Make sure the
        // same measured reserve keeps the chat above the composer afterward.
        await composer.locator('textarea').fill('Line 1\nLine 2\nLine 3\nLine 4\nLine 5');
        const before = await composer.boundingBox();
        await page.evaluate(() => { window.testAvailableHeight -= 32; });
        await page.clock.runFor(500);
        const after = await composer.boundingBox();
        assert.ok(after.y < before.y, 'work-area change should move composer without a window resize');
        checkInViewport(after, available - 32);
        const pane = await page.locator('#ramo-workspace-pane-v180').boundingBox();
        assert.ok(pane.y + pane.height <= after.y - 8, 'workspace reserve follows the composer inset');
        for (const theme of ['graphite', 'paper']) {
          const palette = await page.getByRole('article', { name: 'Your message' }).first().evaluate((el, theme) => {
            document.documentElement.dataset.ramoTheme = theme;
            const ctx = document.createElement('canvas').getContext('2d');
            const rgb = (value) => { ctx.fillStyle = value; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
            return { text: rgb(getComputedStyle(el.querySelector('p')).color), actions: rgb(getComputedStyle(el.querySelector('summary')).color),
              bubble: rgb(getComputedStyle(el).backgroundColor), page: rgb(getComputedStyle(document.body).backgroundColor), border: rgb(getComputedStyle(el).borderTopColor) };
          }, theme);
          assert.ok(contrast(palette.text, palette.bubble) >= 4.5, theme + ' message text');
          assert.ok(contrast(palette.actions, palette.bubble) >= 4.5, theme + ' message actions');
          assert.ok(contrast(palette.bubble, palette.page) >= 1.5, theme + ' bubble fill distinction');
          assert.ok(contrast(palette.border, palette.page) >= 3, theme + ' bubble outline');
        }
      }
      if (width <= 900) await page.getByRole('button', { name: 'Toggle navigation' }).click();
      await page.getByRole('button', { name: /New chat/i }).click();
      await page.evaluate(() => { window.testCore.gpu.checkedAt = Date.now(); });
      await page.clock.runFor(4300);
      const homeCore = page.getByRole('region', { name: 'Ramo Core' });
      await homeCore.waitFor();
      const boundary = await composer.boundingBox();
      const surrounds = page.locator('.oc-core-gpu-readouts');
      if (width >= 1100) {
        await surrounds.waitFor();
        for (const item of ['.oc-core-gpu-model', '.oc-core-gpu-load', '.oc-core-gpu-vram', '.oc-core-gpu-temperature', '.ramo-classic-model']) {
          const box = await homeCore.locator(item).boundingBox();
          checkInViewport(box, boundary.y);
          assert.ok(box.x >= 216 && box.x + box.width <= width, item + ' fits the workspace');
        }
      } else {
        assert.equal(await surrounds.count(), 0);
        await page.locator('#oc-mobile-backdrop').waitFor({state:'hidden'});
        const vram = homeCore.getByText('Device VRAM used');
        await vram.waitFor();
        const bounds = await vram.boundingBox();
        assert.ok(bounds.y >= (await page.locator('.ramo-chat-scroll').boundingBox()).y, 'VRAM is not scrolled out of the short window');
        checkInViewport(bounds, boundary.y);
      }
      await page.close();
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
