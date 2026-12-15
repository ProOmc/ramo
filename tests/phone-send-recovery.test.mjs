import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createTasks } from '../src/runtime/task-manager.cjs';

const executablePath = process.env.RAMO_TEST_CHROMIUM || chromium.executablePath();
const browserOpts = {skip:!fs.existsSync(executablePath) && 'Set RAMO_TEST_CHROMIUM or install Playwright Chromium'};
let bundle;
const compiled = () => bundle ||= build({absWorkingDir:fileURLToPath(new URL('../',import.meta.url)),
  entryPoints:['src/web/ui/app.tsx'],bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},
  define:{'process.env.NODE_ENV':'"production"'}}).then(b=>b.outputFiles[0].text);
const row={id:'main',title:'Main',model:'ollama:fixture',updated:0,revision:4};
const model={id:'ollama:fixture',model:'fixture',label:'Fixture',kind:'ollama',tier:'fast',tiers:['fast'],online:true,ready:true,context:32000};
const question='Check the fixture once';

test('discarding an unreceived ID blocks a late copy even after gateway restart and never abandons a received task', async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-web-delivery-'));
  t.after(()=>fs.rmSync(tmp,{force:true,recursive:true}));
  const queued=createTasks(tmp);
  const send={source:'web',chatId:'chat-id',requestId:'request-id',text:question};
  assert.deepEqual(queued.discardUnreceivedWebSend(send.chatId,send.requestId),{discarded:true});
  const restarted=createTasks(tmp);let ran=0;
  assert.throws(()=>restarted.submit(send,async()=>{ran++;}),/discarded/);
  assert.equal(ran,0);
  const next={...send,requestId:'another-id'};
  await restarted.submit(next,async()=>{ran++;return {text:'fixture result'};});
  assert.equal(restarted.discardUnreceivedWebSend(next.chatId,next.requestId).task.status,'completed');
  await restarted.submit(next,async()=>{ran++;});
  assert.equal(ran,1);
});

async function runBrowser(t,{caseName,received}){
  const browser=await chromium.launch({executablePath});t.after(()=>browser.close());
  const page=await browser.newPage(), requests=[], lookups=[], discard=[], allowed=new Set();
  page.setDefaultTimeout(7000);page.on("pageerror",error=>console.log("Browser fixture:",error.message));
  const app=await compiled();
  let connectionLost=true;
  const results=new Map();
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<div id="root"></div><script src="/app.js"></script>'});
    if(url.pathname==='/app.js')return route.fulfill({contentType:'application/javascript',body:app});
    if(url.pathname==='/api/phone/session')return route.fulfill({json:{authorized:true,required:false}});
    if(url.pathname==='/api/events')return route.fulfill({contentType:'text/event-stream',body:': connected\n\n'});
    if(url.pathname==='/api/bootstrap'){
      const done=results.size>0;
      return route.fulfill({json:{models:[model],chats:[row],activeId:'main',messages:done?
        [{role:'user',text:question,at:1},{role:'assistant',text:'One answer',at:2}]:[],context:{tokens:0,contextWindow:32000}}});
    }
    if(url.pathname==='/api/chat'){
      const payload=route.request().postDataJSON();requests.push(payload);
      if(connectionLost){
        if(received)results.set(payload.requestId,{id:'task-one',status:'completed'});
        return route.abort();
      }
      if(!allowed.has(payload.requestId))allowed.add(payload.requestId);
      results.set(payload.requestId,{id:'task-one',status:'completed'});
      return route.fulfill({json:{chat:row,messages:[{role:'user',text:payload.text,at:1},{role:'assistant',text:'One answer',at:2}]}});
    }
    if(url.pathname==='/api/chat/delivery'){
      const id=url.searchParams.get('requestId');lookups.push(id);
      if(connectionLost)return route.abort();
      return route.fulfill({json:{task:results.get(id)||null}});
    }
    if(url.pathname==='/api/chat/discard-unreceived'){
      const payload=route.request().postDataJSON();discard.push(payload);
      return route.fulfill({json:{discarded:true}});
    }
    return route.fulfill({json:{}});
  });
  await page.goto('http://phone-fixture.test');
  const input=page.getByLabel('Ask Ramo');
  await input.fill(question);
  if(caseName==='attachment'){
    await page.locator('input[type=file]').setInputFiles({name:'fixture.txt',mimeType:'text/plain',buffer:Buffer.from('attachment fixture')});
    await page.getByText('fixture.txt',{exact:true}).waitFor();
  }
  await input.press('Enter');
  await page.getByRole('button',{name:'Check delivery and retry'}).waitFor();
  assert.equal(requests.length,1);
  const key='ramo-web-pending-send-v1:main';
  const journal=JSON.parse(await page.evaluate(key=>localStorage.getItem(key),key));
  assert.equal(journal.requestId,requests[0].requestId);
  assert.equal(journal.attached,caseName==='attachment');
  assert.equal(journal.draftText,question);
  assert(!JSON.stringify(journal).includes('attachment fixture'));
  connectionLost=false;
  if(caseName==='edited')await input.fill('A separate unsent draft');
  await page.reload();
  if(received){
    await page.getByText('One answer',{exact:true}).waitFor();
    await page.waitForFunction(key=>localStorage.getItem(key)===null,key);
    assert.equal(await input.inputValue(),caseName==='edited'?'A separate unsent draft':'');
    assert.equal(requests.length,1,'refresh checks the existing receipt without posting');
  }else{
    await page.getByRole('status').filter({hasText:'No receipt yet'}).waitFor();
    assert(await page.getByRole('button',{name:'Send',exact:true}).isDisabled());
    if(caseName==='attachment'){
      assert.equal(await page.getByRole('button',{name:'Retry same send'}).count(),0);
      await page.getByRole('button',{name:'Discard unreceived attempt'}).click();
      await page.getByRole('alert').filter({hasText:'Reattach the files'}).waitFor();
      assert.deepEqual(discard,[{chatId:'main',requestId:requests[0].requestId}]);
      assert.equal(requests.length,1);
      assert.equal(await input.inputValue(),question);
    }else{
      await page.getByRole('button',{name:'Retry same send'}).click();
      await page.getByText('One answer',{exact:true}).waitFor();
      assert.equal(requests.length,2,'there was one explicit retry');
      assert.equal(requests[1].requestId,requests[0].requestId);
      assert.equal(requests[1].chatId,requests[0].chatId);
      assert.equal(requests[1].expectedRevision,requests[0].expectedRevision);
      assert.equal(requests[1].text,requests[0].text);
      assert.equal(await input.inputValue(),'');
    }
    await page.waitForFunction(key=>localStorage.getItem(key)===null,key);
  }
  assert(lookups.filter(id=>id===requests[0].requestId).length>=2,'both the failed and restored page checked the same delivery ID');
}
test('refresh after a lost acknowledgement reconciles an accepted send with no second POST',browserOpts,t=>runBrowser(t,{caseName:'text',received:true}));
test('refresh before receipt blocks new sends and explicitly retries the original text and ID',browserOpts,t=>runBrowser(t,{caseName:'text',received:false}));
test('refresh after an uncertain file send does not store or replay the file and can safely discard the old ID',browserOpts,t=>runBrowser(t,{caseName:'attachment',received:false}));
test('resolving earlier delivery after refresh does not clear a newer draft',browserOpts,t=>runBrowser(t,{caseName:'edited',received:true}));
