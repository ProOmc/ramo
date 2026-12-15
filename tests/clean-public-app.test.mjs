import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import clean from '../tools/clean-public-app.cjs';
function fixture(t,{mode='public',track=false}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-pkg-clean-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const f=n=>path.join(root,n);
  const write=(name,body)=>{fs.mkdirSync(path.dirname(f(name)),{recursive:true});fs.writeFileSync(f(name),body);};
  const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'pipe'});
  write('.gitignore','app/\nrelease/\n');write('src/config/app-mode.json',JSON.stringify({mode}));write('package.json','{"name":"ramo","private":false}');
  write('app/package.json','{"name":"ramo","main":"electron-main.cjs"}');
  for(const p of ['app/work/app-mode.json','app/agent/runtime/app-mode.json'])write(p,'{"mode":"public"}');
  write('app/stale-runtime.cjs','stale');write('release/Ramo/old.exe','keep');
  git('init','-q');git('add','.');if(track)git('add','-f','app/stale-runtime.cjs');
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','fixture');
  return {root,f,write,git};
}
test('package clean discards only generated public app and leaves prior stage alone',t=>{
  const {root,f}=fixture(t);
  clean.cleanPublicApp(root);clean.cleanPublicApp(root);
  assert.equal(fs.existsSync(f('app')),false);assert.equal(fs.readFileSync(f('release/Ramo/old.exe'),'utf8'),'keep');
});
test('no removal for personal, dirty or app-tracking checkouts and non-generated app',t=>{
  for(const kind of ['personal','dirty','tracked','foreign']){
    const {root,f,write}=fixture(t,{mode:kind==='personal'?'personal':'public',track:kind==='tracked'});
    if(kind==='dirty')write('package.json','{"name":"ramo","private":false,"edited":true}');
    if(kind==='foreign')write('app/package.json','{"name":"my-files"}');
    assert.throws(()=>clean.cleanPublicApp(root));
    assert.equal(fs.readFileSync(f('app/stale-runtime.cjs'),'utf8'),'stale');
  }
});
test('linked app or nested directory is rejected before touching data',t=>{
  for(const nested of [true,false]){
    const {root,f}=fixture(t);
    if(!nested)fs.rmSync(f('app'),{recursive:true});
    fs.symlinkSync(f('release'),f(nested?'app/external':'app'),process.platform==='win32'?'junction':'dir');
    assert.throws(()=>clean.cleanPublicApp(root),/linked|Unsafe entry/);
    if(nested)assert.equal(fs.readFileSync(f('app/stale-runtime.cjs'),'utf8'),'stale');
    assert.equal(fs.readFileSync(f('release/Ramo/old.exe'),'utf8'),'keep');
  }
});
