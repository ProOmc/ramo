import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright';

const root=fileURLToPath(new URL('../',import.meta.url));
const exe=process.env.RAMO_TEST_CHROMIUM || chromium.executablePath();
const browserTest={skip:!fs.existsSync(exe) && 'Set RAMO_TEST_CHROMIUM or install Playwright Chromium'};
const bundle=async options=>(await build({absWorkingDir:root,bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},...options})).outputFiles[0].text;

test('legacy, torn, and invalid draft-route records never supply an implicit cloud model',async()=>{
  const code=await bundle({entryPoints:['src/web/ui/draft-route.ts'],format:'esm'});
  const {readDraftRoute,saveDraftRoute}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
  const records=new Map();globalThis.localStorage={getItem:k=>records.get(k),setItem:(k,v)=>records.set(k,v)};
  try {
    assert.equal(readDraftRoute('old text').model,'');
    const route={model:'api:deliberate',mode:'project',cwd:'C:/Fixture',memoryIsolation:true,thinking:'off'};
    saveDraftRoute('old text',route);assert.deepEqual(readDraftRoute('old text'),route);
    assert.equal(readDraftRoute('different text').model,'');
    saveDraftRoute('old text',{...route,memoryIsolation:undefined});assert.equal(readDraftRoute('old text').model,'');
  } finally {delete globalThis.localStorage;}
});

test('Finish setup keeps offline local tiers and honors a deliberate cloud replacement',browserTest,async()=>{
  const app=await bundle({stdin:{resolveDir:root,loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client';
    import {SetupScreen} from './src/ui/setup/SetupScreen';
    import {RamoDialogProvider} from './src/ui/dialogs/RamoDialog';
    window.ramoDesktop={setup:{get:async()=>({complete:true,ollamaPort:11434,tiers:{fast:'local:1b',smart:'local:1b',superSmart:'local:1b'}}),save:async x=>window.saved=x},
      apiProviders:{knownStatus:async()=>[],list:async()=>[{id:'provider',name:'Cloud',provider:'openai',providerModel:'fixture'}]},
      ollamaModels:async()=>({online:false,port:11434,models:[]})};
    createRoot(document.getElementById('root')).render(<RamoDialogProvider><SetupScreen embedded/></RamoDialogProvider>);
  `}});const browser=await chromium.launch({executablePath:exe});
  try {
    const p=await browser.newPage();await p.route('**/*',r=>r.fulfill({body:'<div id="root"></div>',contentType:'text/html'}));
    await p.goto('http://fixture.test');await p.addScriptTag({content:app});await p.getByText('Ready to finish').waitFor();
    const fast=p.getByLabel('fast model',{exact:true}),finish=p.getByRole('button',{name:'Finish setup'});
    assert.equal(await fast.inputValue(),'local:1b');await finish.click();
    assert.deepEqual(await p.evaluate(()=>window.saved.tiers),{fast:'local:1b',smart:'local:1b',superSmart:'local:1b'});
    await fast.selectOption('api:provider');await finish.click();
    assert.deepEqual(await p.evaluate(()=>window.saved.tiers),{fast:'api:provider',smart:'local:1b',superSmart:'local:1b'});
  } finally {await browser.close();}
});

test('phone reload keeps a local isolated project draft; a legacy draft waits for explicit selection',browserTest,async()=>{
  const web=await bundle({entryPoints:['src/web/ui/app.tsx']});const browser=await chromium.launch({executablePath:exe});
  try {
    const p=await browser.newPage(), launches=[];let created;
    const model=(id,kind,tier)=>({id,model:id,label:id,detail:'fixture',kind,tier,tiers:[tier],online:true,ready:true,context:32000});
    const boot={models:[model('api:cloud','api','fast'),model('ollama:local','ollama','smart')],chats:[{id:'main',title:'Main',model:'api:cloud',updated:0}],activeId:'main',messages:[],context:{tokens:0,contextWindow:32000}};
    await p.route('**/*',r=>{
      const {pathname}=new URL(r.request().url());
      if(pathname==='/app.js')return r.fulfill({body:web,contentType:'application/javascript'});
      if(pathname==='/')return r.fulfill({body:'<div id="root"></div><script src="/app.js"></script>',contentType:'text/html'});
      if(pathname==='/api/events')return r.fulfill({contentType:'text/event-stream',body:': connected\n\n'});
      if(pathname==='/api/chat/new'){const body=r.request().postDataJSON();launches.push(body);created={id:'new',...body};return r.fulfill({json:{chat:created,messages:[]}});}
      if(pathname==='/api/chat')return r.fulfill({json:{chat:created,messages:[]}});
      return r.fulfill({json:pathname==='/api/bootstrap'?boot:pathname==='/api/phone/session'?{authorized:true,required:false}:{}});
    });
    const input=p.getByLabel('Ask Ramo');
    const settings=async()=>{await p.getByLabel('Chat settings').click();await p.locator('details').evaluateAll(nodes=>nodes.forEach(n=>n.open=true));};
    await p.goto('http://fixture.test');await p.getByLabel('Open navigation').click();
    await p.getByRole('button',{name:/New chat|New conversation/i}).first().click();await settings();
    await p.getByRole('button',{name:/ollama:local/}).click();await p.getByLabel('Isolate from personal memory').check();
    await p.getByRole('button',{name:'PC project',exact:true}).click();await p.getByLabel('PC project path').fill('C:/Fixture');await p.getByRole('button',{name:'Apply workspace'}).click();
    await p.getByLabel('Back to chat').click();await input.fill('private draft');await p.reload();
    await input.waitFor();assert.equal(await input.inputValue(),'private draft');
    await input.press('Enter');await p.waitForFunction(()=>window.sessionStorage.getItem('ramo-selected')==='new');
    assert.deepEqual(launches[0],{model:'ollama:local',mode:'project',cwd:'C:/Fixture',memoryIsolation:true,thinking:'on'});
    // Simulate an upgrade from an older build that saved only the text.
    await p.evaluate(()=>{sessionStorage.setItem('ramo-selected','__draft');localStorage.setItem('ramo-chat-draft:__draft','older private draft');localStorage.removeItem('ramo-web-new-draft-route-v1');});
    await p.reload();await input.waitFor();await input.press('Enter');await p.getByRole('alert').filter({hasText:'Choose a model'}).waitFor();
    assert.equal(launches.length,1);assert.equal(await input.inputValue(),'older private draft');
    await settings();await p.getByRole('button',{name:/api:cloud/}).click();await p.getByLabel('Back to chat').click();
    await input.press('Enter');await p.waitForFunction(()=>window.sessionStorage.getItem('ramo-selected')==='new');
    assert.equal(launches.length,2);assert.equal(launches[1].model,'api:cloud');assert.equal(launches[1].memoryIsolation,true);
  } finally {await browser.close();}
});
