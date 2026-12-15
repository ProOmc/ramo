import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import release from '../tools/release-files.cjs';
import electron from '../tools/bootstrap-electron.cjs';
const commit='a'.repeat(40), version='3.0.0';
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-stage-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=(name)=>path.join(root,name);
  const write=(name,text)=>{fs.mkdirSync(path.dirname(file(name)),{recursive:true});fs.writeFileSync(file(name),text);};
  for(const name of ['src/config/app-mode.json','app/work/app-mode.json','app/agent/runtime/app-mode.json']) write(name,'{"mode":"public"}');
  for(const name of ['vendor/electron/Ramo.exe','vendor/electron/resources.pak','vendor/electron/locales/en-US.pak','app/index.html','LICENSE','NOTICE','vendor/THIRD-PARTY-NOTICES.txt']) write(name,name);
  write('package.json',JSON.stringify({version}));
  return {root,file,write};
}
test('a fresh stage drops stale runtime files; verification detects changes anywhere',t=>{
  const {root,file,write}=fixture(t);
  write('release/Ramo/removed.dll','old');
  const dir=file('release/Ramo');
  release.stage(root,{commit});
  assert.equal(fs.existsSync(path.join(dir,'removed.dll')),false);
  assert.equal(release.verifyStage(dir,commit,version).sourceCommit,commit);
  for(const name of ['injected.dll','locales/extra.pak','resources/app/unknown.txt']) {
    write('release/Ramo/'+name,'extra');
    assert.throws(()=>release.verifyStage(dir,commit,version),/mismatch/);
    fs.unlinkSync(path.join(dir,name));
  }
  write('release/Ramo/Ramo.exe','changed');
  assert.throws(()=>release.verifyStage(dir,commit,version),/Ramo.exe/);
  release.stage(root,{commit});
  fs.unlinkSync(path.join(dir,'resources.pak'));
  assert.throws(()=>release.verifyStage(dir,commit,version),/resources.pak/);
  assert.throws(()=>release.verifyStage(dir,'b'.repeat(40),version),/source commit/);
});
test('failed preflight or incomplete inputs leave last staged package untouched',t=>{
  const {root,file,write}=fixture(t);
  release.stage(root,{commit});
  write('app/work/app-mode.json','{"mode":"personal"}');
  assert.throws(()=>release.stage(root,{commit}),/non-public/);
  write('app/work/app-mode.json','{"mode":"public"}');
  fs.unlinkSync(file('vendor/THIRD-PARTY-NOTICES.txt'));
  assert.throws(()=>release.stage(root,{commit}));
  assert.equal(release.verifyStage(file('release/Ramo'),commit,version).mode,'public');
});
test('source identity rejects missing archive SHA, dirty checkout and mismatched HEAD',t=>{
  const {root,write}=fixture(t);
  assert.throws(()=>release.sourceCommit(root,''),/full RAMO_SOURCE_COMMIT/);
  assert.equal(release.sourceCommit(root,commit),commit);
  const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'pipe',encoding:'utf8'}).trim();
  git('init','-q'); git('add','.'); git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const head=git('rev-parse','HEAD');
  assert.equal(release.sourceCommit(root),head);
  assert.throws(()=>release.sourceCommit(root,commit),/differs/);
  write('NOTICE','changed'); assert.throws(()=>release.sourceCommit(root),/modified/);
});
test('repeat Electron bootstrap skips extraction, repairs corrupt exe, and refreshes changed archive',t=>{
  const {file,write}=fixture(t); let count=0;
  const args={archive:'verified-input',archiveHash:'hash-A',receipt:file('receipt.json'),dest:file('vendor/electron'),unzip:()=>{
    count++; fs.rmSync(file('vendor/electron'),{recursive:true,force:true});
    write('vendor/electron/electron.exe','stock'); write('vendor/electron/resources.pak','pak'); write('vendor/electron/locales/en-US.pak','locale');
  }};
  assert.equal(electron.ensureElectron(args),true);
  assert.equal(electron.ensureElectron(args),false);
  write('vendor/electron/Ramo.exe','corrupt');
  assert.equal(electron.ensureElectron(args),true);
  assert.equal(electron.ensureElectron({...args,archiveHash:'hash-B'}),true);
  assert.equal(count,3);
});
