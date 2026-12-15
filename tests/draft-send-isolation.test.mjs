import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Run with the Playwright Chromium install, or RAMO_TEST_CHROMIUM pointing at
// an existing Chromium. No real model, credentials, or network required.
const executable = process.env.RAMO_TEST_CHROMIUM || chromium.executablePath();
const root = fileURLToPath(new URL('../', import.meta.url));
test('switching chats during the first model save never dispatches the draft into another conversation', {
  skip: !fs.existsSync(executable) && 'Install Playwright Chromium or set RAMO_TEST_CHROMIUM',
}, async () => {
  const { outputFiles } = await build({ stdin: { loader:'tsx', resolveDir:root, contents:`
    import { createRoot } from 'react-dom/client';
    import { ShellProvider, useShell } from './src/ui/lib/hooks';
    import { Sidebar } from './src/ui/layout/Sidebar';
    import { Composer } from './src/ui/conversation/Composer';
    import { RamoDialogProvider } from './src/ui/dialogs/RamoDialog';
    const data = {activeChatId:'main',chats:[{id:'main',messages:[]},{id:'other',title:'Other chat',messages:[{user:'Other chat',assistant:'Old reply'}]}]};
    const store = { data, activeChat:()=>data.chats.find(c=>c.id===data.activeChatId), save:()=>true };
    window.__ramoModelRegistry=[{id:'ollama:fixture',model:'fixture',ready:true,kind:'ollama'}];
    window.RamoState={get:()=>''}; window.sent=[]; let sequence=0;
    const api = window.__ramoAssistantInstance = {
      engine:{store},modelName:()=>'fixture',
      createChatSession:async()=>{ const id='fresh-'+(++sequence); data.chats.push({id,messages:[]}); data.activeChatId=id; api.pendingDocument=null; return id; },
      selectChatSession:async id=>{data.activeChatId=id;api.pendingDocument=id==='other'?{kind:'text',name:'other.txt',content:'belongs to B'}:null;return id;},
      askAI:async args=>{window.sent.push({visible:data.activeChatId,...args});}
    };
    window.RamoApplication={selectChatModel:async()=>{await new Promise(resolve=>window.release=resolve);}};
    function Status(){const {toast}=useShell();return <output>{toast?.text}</output>;}
    createRoot(document.getElementById('root')).render(<ShellProvider><RamoDialogProvider><Sidebar/><Composer/><Status/></RamoDialogProvider></ShellProvider>);
  ` }, loader:{'.css':'empty'},jsx:'automatic',bundle:true,write:false,format:'iife',define:{'process.env.NODE_ENV':'"production"'} });
  const browser = await chromium.launch({headless:true,executablePath:executable});
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));
    await page.goto('http://fixture.test/');
    await page.addScriptTag({content:outputFiles[0].text});
    const newChat = page.getByRole('button',{name:/New chat/i}).first();
    const input=page.getByRole('textbox',{name:'Ask Ramo'});
    await newChat.click();
    await input.fill('Private draft A');
    await page.locator('input[type=file]').setInputFiles({name:'draft-a.txt',mimeType:'text/plain',buffer:Buffer.from('attachment A')});
    await page.locator('.oc-attached-text').filter({hasText:'draft-a.txt'}).waitFor();
    await input.press('Enter');
    await page.waitForFunction(()=>typeof window.release==='function');
    await page.locator('[data-chat-id="other"]').click();
    await page.evaluate(()=>{window.release();window.release=null;});
    await page.waitForFunction(()=>window.sent.length || document.querySelector('output')?.textContent.includes('not sent'));
    assert.deepEqual(await page.evaluate(()=>window.sent),[], 'navigation must cancel rather than send to B');
    assert.equal(await input.inputValue(),'');
    assert.match(await page.locator('.oc-attached-text').innerText(),/other\.txt/);
    await newChat.click();
    assert.equal(await input.inputValue(),'Private draft A');
    assert.match(await page.locator('.oc-attached-text').innerText(),/draft-a\.txt/);
    await input.press('Enter');
    await page.waitForFunction(()=>typeof window.release==='function');
    await page.evaluate(()=>window.release());
    await page.waitForFunction(()=>window.sent.length===1);
    const [sent]=await page.evaluate(()=>window.sent);
    assert.equal(sent.TEXT,'Private draft A');assert.equal(sent.attachment.content,'attachment A');
    assert.equal(sent.visible,sent.expectedChatId);assert.notEqual(sent.visible,'other');
    await page.locator('[data-chat-id="other"]').click();
    assert.match(await page.locator('.oc-attached-text').innerText(),/other\.txt/);
  } finally {await browser.close();}
});

test('the runtime checks the expected recipient after asynchronous initialization, before touching either chat', async () => {
  const result = await build({entryPoints:[root+'src/renderer/application.ts'],bundle:true,platform:'node',format:'esm',write:false});
  const {RamoApplication} = await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
  let open='a', release;
  const delayed = new Promise(resolve=>{release=resolve;});
  const application={initialize:()=>delayed};
  const otherAttachment={name:'other.txt'};
  const other={id:'b',pendingDocument:otherAttachment};
  const host={engine:{store:{activeChat:()=>open==='b'?other:{id:'a'}}}};
  const turn=RamoApplication.prototype.prompt.call(application,host,'Private draft A',{expectedChatId:'a',attachment:{name:'a.txt'}});
  open='b';release();
  await assert.rejects(turn,/not sent/);
  assert.equal(other.pendingDocument,otherAttachment);
  assert.equal(host.session,undefined);
});
