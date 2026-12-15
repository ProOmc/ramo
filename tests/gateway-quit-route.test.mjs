import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { createRamoWeb } from '../src/web/server.cjs';
import { connect, discover, location } from '../src/runtime/agent-controller.cjs';
import { createDesktopGateway } from '../src/runtime/desktop-gateway.cjs';
const appDir=import.meta.dirname;

test('authenticated desktop close keeps opted-in phone or custom schedule, not the default nightly Feed', async (t)=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-quit-route-')), token=randomUUID();
  const service=Object.assign(new EventEmitter(),{request:async()=>[]});
  let phoneRunning=true, requests=0;
  const gateway=createRamoWeb({dataDir,token,service,phoneStatus:()=>({running:phoneRunning}),shutdown:async()=>{requests++;}});
  await new Promise(resolve=>gateway.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    const closed=new Promise(resolve=>gateway.server.once('close',resolve));
    gateway.server.close();gateway.server.closeAllConnections();
    await closed;gateway.attachments.cleanup();
    fs.rmSync(dataDir,{recursive:true,force:true});
  });
  const info={port:gateway.server.address().port,token};
  const quit=desktopClose=>connect(info,'/api/service/quit',{desktopClose});
  assert.deepEqual(await quit(true),{ok:true,kept:true});
  assert.equal(requests,0);
  phoneRunning=false;
  const file=path.join(dataDir,'automations.json');
  const saved=JSON.parse(fs.readFileSync(file,'utf8'));
  saved.automations.push({id:'fixture-monitor',enabled:true,trigger:{type:'every',every:'24h'},action:{type:'prompt',text:'Mock'}});
  fs.writeFileSync(file,JSON.stringify(saved));
  assert.deepEqual(await quit(true),{ok:true,kept:true});
  assert.equal(requests,0);
  assert.deepEqual(await quit(false),{ok:true,kept:false});
  assert.equal(requests,1);
  saved.automations.pop();fs.writeFileSync(file,JSON.stringify(saved));
  assert.deepEqual(await quit(true),{ok:true,kept:false});
  assert.equal(requests,2);
});

test('the actual gateway exits and releases its startup files on desktop shutdown', {timeout:12000}, async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-owned-service-'));
  fs.writeFileSync(path.join(root,'automations.json'),JSON.stringify({enabled:false,automations:[]}));
  let owned, stderr='';
  t.after(()=>{
    if(owned?.exitCode===null&&owned?.signalCode===null)owned.kill('SIGKILL');
    fs.rmSync(root,{recursive:true,force:true});
  });
  const gateway=createDesktopGateway(root,appDir,{
    async ensure(currentRoot,_,{desktopOwner,onSpawn}){
      const env={...process.env,RAMO_DATA_DIR:currentRoot,RAMO_DESKTOP_OWNER:JSON.stringify(desktopOwner)};
      for(const key of Object.keys(env))if(key.startsWith('RAMO_DISCORD_')||key.startsWith('RAMO_WEB_'))delete env[key];
      owned=spawn(process.execPath,[path.join(appDir,'../src/runtime/agent-service.cjs')],{env,stdio:['ignore','ignore','pipe']});
      onSpawn(owned);
      owned.stderr.on('data',bytes=>stderr+=bytes);
      for(let attempt=0;attempt<100;attempt++){
        if(owned.exitCode!==null)throw Error('Gateway exited before discovery: '+stderr);
        const record=await discover(currentRoot);
        if(record)return record;
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      throw Error('Gateway did not come online: '+stderr);
    },
  });
  assert.ok((await gateway.info()).owner.launchId);
  assert.equal(await gateway.quit(),'stopped');
  assert.equal(owned.exitCode,0,stderr);
  assert.equal(fs.existsSync(location(root)),false);
  assert.equal(fs.existsSync(location(root)+'.lock'),false);
});
