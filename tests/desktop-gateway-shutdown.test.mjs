import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createDesktopGateway } from '../src/runtime/desktop-gateway.cjs';
import { WorkService } from '../src/runtime/service.cjs';

const appDir = import.meta.dirname;
class Child extends EventEmitter {
  pid=1234;
  exitCode=null;
  signalCode=null;
  connected=true;
  kills=[];
  finish() { this.exitCode=0; this.emit('exit',0,null); }
  kill(signal) { this.kills.push(signal); this.finish(); }
}

const fixture = ({ mode='owned', keep=false, exit=true } = {}) => {
  const child=new Child(), requests=[];
  let manifest=null, spawns=0;
  const deps={
    async ensure(_,__, opts) {
      assert.equal(opts.signal.aborted,false);
      const own=opts.desktopOwner;
      manifest={pid:1234,token:'sample-token',owner:{...own}};
      if(mode==='owned'){spawns++;opts.onSpawn(child);}
      else if(mode==='external'){manifest.owner=null;}
      else if(mode==='other-install'){manifest.owner.install+= '/different';}
      else {manifest.owner.launchId='earlier-desktop';}
      return manifest;
    },
    async discover(){return manifest;},
    async connect(record,route,body){
      requests.push({pid:record.pid,route,body});
      if(keep&&body.desktopClose)return {ok:true,kept:true};
      if(exit){
        if(mode==='owned')child.finish();
        else setTimeout(()=>{manifest=null},10);
      }
      return {ok:true,kept:false};
    },
    readRecord:()=>manifest, graceMs:45, startupGraceMs:8,
  };
  const gateway=createDesktopGateway('/unused',appDir,deps);
  return {gateway,child,requests,spawns:()=>spawns};
};

test('ordinary desktop close stops its gateway gracefully, and cannot start another one', async()=>{
  const {gateway,child,requests,spawns}=fixture();
  await gateway.info();
  assert.equal(await gateway.quit(),'stopped');
  assert.equal(await gateway.quit(),'stopped');
  await assert.rejects(gateway.info(),/shutting down/);
  assert.deepEqual(requests,[{pid:1234,route:'/api/service/quit',body:{desktopClose:true}}]);
  assert.deepEqual(child.kills,[]);
  assert.equal(spawns(),1);
});

test('ordinary close preserves an affirmative background lease; explicit Quit requests a stop', async()=>{
  const normal=fixture({keep:true});
  await normal.gateway.info();
  assert.equal(await normal.gateway.quit(),'kept');
  assert.deepEqual(normal.child.kills,[]);
  const explicit=fixture({keep:true});
  await explicit.gateway.info();
  assert.equal(await explicit.gateway.quit({explicit:true}),'stopped');
  assert.equal(explicit.requests[0].body.desktopClose,false);
});

test('even explicit quit never sends shutdown to an unowned or other-install gateway', async()=>{
  for(const mode of ['external','other-install']){
    const {gateway,child,requests}=fixture({mode});
    await gateway.info();
    assert.equal(await gateway.quit({explicit:true}),'external');
    assert.deepEqual(requests,[]);
    assert.deepEqual(child.kills,[]);
  }
});

test('same-install background service from an earlier desktop is awaited, never signaled', async()=>{
  const prior=fixture({mode:'adopted'});
  await prior.gateway.info();
  assert.equal(await prior.gateway.quit({explicit:true}),'stopped');
  assert.deepEqual(prior.child.kills,[]);
  const stubborn=fixture({mode:'adopted',exit:false});
  await stubborn.gateway.info();
  assert.equal(await stubborn.gateway.quit({explicit:true}),'unconfirmed');
  assert.deepEqual(stubborn.child.kills,[]);
});

test('an owned direct child that misses its acknowledged grace period is the only force-stop target', async()=>{
  const {gateway,child}=fixture({exit:false});
  await gateway.info();
  assert.equal(await gateway.quit(),'stopped');
  assert.deepEqual(child.kills,['SIGKILL']);
});

test('desktop teardown cancels pending startup and does not spawn a replacement', async()=>{
  const gateway=createDesktopGateway('/unused',appDir,{
    ensure:(_,__,{signal})=>new Promise((resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(new Error('Startup stopped')),{once:true});
    }),
    discover:async()=>null,
  });
  const opening=assert.rejects(gateway.info(),/Startup stopped/);
  assert.equal(await gateway.quit(),'not-running');
  await opening;
  await assert.rejects(gateway.info(),/shutting down/);
});

test('worker exit acknowledgement is not an excuse to kill the worker before it has disposed its session', async()=>{
  const worker=new WorkService({});
  const child=worker.child=new Child();
  worker.send=async name=>{assert.equal(name,'shutdown');setTimeout(()=>child.finish(),40);return true;};
  await worker.close();
  assert.equal(child.exitCode,0);
  assert.deepEqual(child.kills,[]);
});

test('a worker start already in flight cannot fork after close begins',async()=>{
  const worker=new WorkService({});
  let release;
  worker.gateway=()=>new Promise(resolve=>{release=resolve;});
  const opening=assert.rejects(worker.start(),/session service is closed/);
  await worker.close();
  release();
  await opening;
  assert.equal(worker.child,undefined);
});

test('ordinary close of an unpublished direct child defers the decision to its startup leases',async()=>{
  const child=new Child();let publish;
  const gateway=createDesktopGateway('/unused',appDir,{
    ensure:(_,__,opts)=>{opts.onSpawn(child);return new Promise(done=>{publish=done})},
    discover:async()=>null, startupGraceMs:0,
  });
  const opened=gateway.info();
  assert.equal(await gateway.quit(),'deferred');
  assert.deepEqual(child.kills,[]);
  publish({});await opened;
});
