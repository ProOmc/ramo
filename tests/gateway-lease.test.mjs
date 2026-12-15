import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import lease from '../src/runtime/gateway-lease.cjs';

const acquire=lease.acquireGatewayLease;
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ramo-lease-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return path.join(dir,'agent.json');
}
const absent={discover:async()=>null,legacyBusy:()=>false};

test('a SQLite owner excludes other new gateways and both legacy O_EXCL and stale-file unlink',async t=>{
  const info=fixture(t),marker=info+'.lock';
  const release=await acquire(info,absent);
  assert.equal(typeof release,'function');
  try {
    assert.equal(await acquire(info,absent),null);
    assert.throws(()=>fs.writeFileSync(marker,String(process.pid),{flag:'wx'}));
    assert.throws(()=>fs.unlinkSync(marker));
    assert.ok(fs.statSync(marker).isDirectory());
  } finally {release()}
  assert.equal(fs.existsSync(marker),false);
});
test('a new process may recover the lock after the previous process exits without running cleanup',async t=>{
  const info=fixture(t),mod=fileURLToPath(new URL('../src/runtime/gateway-lease.cjs',import.meta.url));
  const code='require(process.argv[1]).acquireGatewayLease(process.argv[2],{discover:async()=>null}).then(r=>{if(!r)process.exit(1);process.send("held");process.once("message",()=>process.exit(23))})';
  const child=spawn(process.execPath,['-e',code,mod,info],{stdio:['ignore','ignore','inherit','ipc']});
  const exiting=once(child,'exit');
  try {
    assert.deepEqual(await once(child,'message'),['held',undefined]);
    assert.equal(await acquire(info,absent),null);
  } finally {child.send('exit-without-cleanup');await exiting}
  assert.equal(child.exitCode,23);
  assert.ok(fs.statSync(info+'.lock').isDirectory());
  const release=await acquire(info,absent);
  assert.equal(typeof release,'function');release();
});
test('reclaims empty and unrelated live-PID legacy markers without touching their processes',async t=>{
  const info=fixture(t);
  for(const text of ['',String(process.pid)]) {
    fs.writeFileSync(info+'.lock',text);
    const release=await acquire(info,absent);
    assert.equal(typeof release,'function');release();
  }
});
test('legacy service startup, healthy discovery, or protocol mismatch never grants takeover',async t=>{
  const info=fixture(t),marker=info+'.lock';fs.writeFileSync(marker,'legacy');
  assert.equal(await acquire(info,{discover:async()=>null,legacyBusy:()=>true}),null);
  assert.equal(fs.readFileSync(marker,'utf8'),'legacy');
  assert.equal(await acquire(info,{discover:async()=>({pid:42}),legacyBusy:()=>assert.fail()}),null);
  assert.equal(fs.readFileSync(marker,'utf8'),'legacy');
  await assert.rejects(acquire(info,{discover:async()=>{throw Error('different protocol')},legacyBusy:()=>assert.fail()}),/different protocol/);
  assert.equal(fs.readFileSync(marker,'utf8'),'legacy');
});
