'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const MANIFEST = 'RAMO-BUILD.json';
const fullSHA = /^[a-f0-9]{40}$/;
function sourceCommit(root, archiveCommit = process.env.RAMO_SOURCE_COMMIT) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], {encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
  let top;
  try { top = git('rev-parse', '--show-toplevel'); } catch { /* source archive */ }
  if (top && fs.realpathSync(top) === fs.realpathSync(root)) {
    const sha = git('rev-parse', 'HEAD');
    if (archiveCommit && archiveCommit !== sha) throw Error('RAMO_SOURCE_COMMIT differs from checkout HEAD.');
    if (git('status','--porcelain','--untracked-files=normal')) throw Error('Cannot stage a public build from a modified checkout.');
    if (fullSHA.test(sha)) return sha;
  }
  if (!fullSHA.test(archiveCommit || '')) throw Error('Stage from the public Git checkout, or supply its full RAMO_SOURCE_COMMIT when building a source archive.');
  return archiveCommit;
}
function inventory(root) {
  const files = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { visit(file); continue; }
      if (!entry.isFile()) throw Error('Non-regular file in public release: '+file);
      const name = path.relative(root,file).split(path.sep).join('/');
      if (name !== MANIFEST) files.push([name,crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
    }
  }
  visit(root);
  return Object.fromEntries(files.sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0));
}
function verifyStage(dir, commit, version) {
  const m = JSON.parse(fs.readFileSync(path.join(dir,MANIFEST),'utf8'));
  if (m.schema !== 1 || m.mode !== 'public' || !fullSHA.test(m.sourceCommit) || m.sourceCommit !== commit || m.version !== version)
    throw Error('Release manifest does not match the expected source commit, version or public mode.');
  const actual = inventory(dir);
  for (const name of new Set([...Object.keys(actual), ...Object.keys(m.files || {})])) {
    if (!Object.hasOwn(actual,name) || !Object.hasOwn(m.files || {},name) || actual[name] !== m.files[name])
      throw Error('Release manifest mismatch: '+name);
  }
  return m;
}
function stage(root, {commit=sourceCommit(root)}={}) {
  if (!fullSHA.test(commit)) throw Error('Expected full source commit.');
  for (const file of ['src/config/app-mode.json','app/work/app-mode.json','app/agent/runtime/app-mode.json']) {
    if (JSON.parse(fs.readFileSync(path.join(root,file),'utf8')).mode !== 'public') throw Error('Refusing to stage a non-public build: '+file);
  }
  if (fs.existsSync(path.join(root,'app/api-providers.json'))) throw Error('Refusing to stage a provider credential store.');
  const version = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version;
  const parent = path.join(root,'release'), dest = path.join(parent,'Ramo');
  fs.mkdirSync(parent,{recursive:true});
  const temp = fs.mkdtempSync(path.join(parent,'.ramo-stage-')), next=path.join(temp,'next'), old=path.join(temp,'previous');
  let keepOld = false;
  try {
    fs.cpSync(path.join(root,'vendor/electron'),next,{recursive:true});
    const appDir = path.join(next,'resources','app');
    if (fs.existsSync(appDir)) throw Error('Unexpected app in Electron input; use a clean bootstrap.');
    fs.cpSync(path.join(root,'app'),appDir,{recursive:true});
    for (const name of ['LICENSE','NOTICE']) fs.copyFileSync(path.join(root,name),path.join(next,name));
    fs.copyFileSync(path.join(root,'vendor/THIRD-PARTY-NOTICES.txt'),path.join(next,'THIRD-PARTY-NOTICES.txt'));
    const files = inventory(next);
    if (!Object.hasOwn(files,'Ramo.exe')) throw Error('Electron runtime is missing Ramo.exe.');
    const manifest={schema:1,mode:'public',version,sourceCommit:commit,files};
    fs.writeFileSync(path.join(next,MANIFEST),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
    if (fs.existsSync(dest)) { fs.renameSync(dest,old); keepOld=true; }
    try { fs.renameSync(next,dest); }
    catch (error) {
      if (keepOld) { fs.renameSync(old,dest); keepOld=false; }
      throw error;
    }
    keepOld=false;
    return manifest;
  } finally {
    // If an unexpected filesystem error stopped rollback, retain the previous
    // stage for manual recovery rather than erasing the last known copy.
    if (!keepOld) fs.rmSync(temp,{recursive:true,force:true});
  }
}
module.exports = {MANIFEST, inventory, verifyStage, sourceCommit, stage};
