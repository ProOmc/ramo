'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

// Called only while migrating an old PID-file lock. A missing manifest is
// NOT proof that a legacy gateway has exited: it publishes only after startup.
// Inspect for a live packaged Node gateway, without signaling a PID and
// without returning other applications' command lines to Ramo.
function legacyMayBeStarting() {
  try {
    if (process.platform === 'win32') {
      const win = process.env.SystemRoot;
      if (!win || !path.win32.isAbsolute(win)) return true;
      const ps = path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe');
      const code = "$ErrorActionPreference='Stop';$busy=0;Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { if ($_.ProcessId -ne " + process.pid +
        " -and ((!$_.CommandLine) -or ($_.CommandLine -match 'agent-service\\.cjs'))) { $busy=1 } };[Console]::Write($busy)";
      return String(execFileSync(ps,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{timeout:5000,windowsHide:true,stdio:['ignore','pipe','ignore']})).trim() !== '0';
    }
    if (process.platform !== 'linux') return true;
    for (const pid of fs.readdirSync('/proc').filter(s=>/^\d+$/.test(s)&&Number(s)!==process.pid)) {
      try {
        if (!/^node(?:js)?$/.test(fs.readFileSync('/proc/'+pid+'/comm','utf8').trim())) continue;
        const cmd=fs.readFileSync('/proc/'+pid+'/cmdline','utf8');
        if (/agent-service\.cjs/i.test(cmd)) return true;
      } catch(e) { if(e.code!=='ENOENT' && e.code!=='ESRCH')return true; }
    }
    return false;
  } catch { return true; } // inaccessible process inventory: preserve the old marker
}

const sameFile = (a,b)=>a.dev===b.dev && a.ino===b.ino && a.mtimeMs===b.mtimeMs && a.size===b.size;

// New gateways use a process-lifetime SQLite write transaction. The directory
// at the *old* marker path reserves that name for compatibility: legacy code
// cannot exclusive-create a PID file there, nor unlink it as a stale PID file.
// No new gateway trusts the process number left by a crashed predecessor.
// Keep live lease connections strongly referenced: if a caller drops the
// returned release function, GC must not finalize the DatabaseSync (which
// would roll back the transaction and silently free the lock).
const liveLeaseConnections = new Set();

async function acquireGatewayLease(info,{discover,legacyBusy=legacyMayBeStarting}={}) {
  const dir=path.dirname(info), marker=info+'.lock';
  fs.mkdirSync(dir,{recursive:true});
  const db=new DatabaseSync(info+'.lease.sqlite');
  liveLeaseConnections.add(db);
  let ownsMarker=false,retired=null,acquired=false,released=false;
  const release=()=>{
    if(released)return;
    released=true;
    try { if(ownsMarker)fs.rmdirSync(marker); } catch {}
    try {
      if(retired){
        // Restore a displaced legacy marker on failure, never overwrite a
        // concurrent winner. A hard link preserves any open legacy descriptor.
        if(!acquired) {
          try { fs.linkSync(retired,marker); } catch(e) { if(e.code!=='EEXIST')return; }
        }
        fs.unlinkSync(retired);
      }
    } catch {} finally { liveLeaseConnections.delete(db); db.close(); }
  };
  try {
    try { db.exec('BEGIN IMMEDIATE'); }
    catch(e) { if(e.errcode===5||e.errcode===6){release();return null}throw e; }
    if(await discover()){release();return null}
    try { fs.mkdirSync(marker);ownsMarker=true; }
    catch(e) {
      if(e.code!=='EEXIST')throw e;
      const old=fs.lstatSync(marker);
      if(old.isDirectory()) {
        if(fs.readdirSync(marker).length)throw Error('Unknown service lock directory; left untouched.');
        ownsMarker=true; // kernel released the predecessor's SQLite lock
      } else {
        if(!old.isFile())throw Error('Unknown service lock; left untouched.');
        // A very recent marker may be between legacy exclusive-create and write.
        // A marker older than this boot cannot belong to a pre-reboot process.
        const preBoot=old.mtimeMs < Date.now()-os.uptime()*1000-5000;
        if(!preBoot && legacyBusy()){release();return null}
        retired=marker+'.retired-'+randomUUID();
        fs.renameSync(marker,retired);
        if(!sameFile(old,fs.lstatSync(retired))){release();return null}
        try { fs.mkdirSync(marker);ownsMarker=true; }
        catch(error) { if(error.code==='EEXIST'){release();return null}throw error; }
        // An old starter can claim the regular file in the switchover gap.
        // It cannot remove our DIRECTORY via its stale-file unlink. Validate
        // the moved identity and check health before touching user data.
        if(await discover()){release();return null}
      }
    }
    acquired=true;
    if(retired){fs.unlinkSync(retired);retired=null}
    return release;
  } catch(e){release();throw e}
}
module.exports={acquireGatewayLease};
