'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto=require('node:crypto');
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function ensureElectron({archive,dest,receipt,archiveHash,unzip}) {
  const executable=path.join(dest,'Ramo.exe'), original=path.join(dest,'electron.exe');
  // The staged tree uses Ramo.exe. Checking for electron.exe after renaming it
  // meant that every bootstrap deleted and unpacked a valid runtime again.
  try {
    const saved=JSON.parse(fs.readFileSync(receipt,'utf8'));
    if (saved.archive === archiveHash && !fs.existsSync(original) &&
        fs.existsSync(path.join(dest,'resources.pak')) && fs.existsSync(path.join(dest,'locales','en-US.pak')) &&
        saved.executable === digest(executable)) return false;
  } catch { /* absent/incomplete/old installation */ }
  fs.rmSync(receipt,{force:true});
  unzip(archive,dest);
  fs.renameSync(original,executable);
  fs.writeFileSync(receipt,JSON.stringify({archive:archiveHash,executable:digest(executable)})+'\n');
  return true;
}
module.exports={ensureElectron};
