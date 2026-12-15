'use strict';
const fs=require('node:fs'), path=require('node:path'), {execFileSync}=require('node:child_process');
const {sourceCommit}=require('./release-files.cjs');

function cleanPublicApp(root) {
  root=fs.realpathSync(root);
  // Never accept a target path from a CLI or environment variable.
  const app=path.join(root,'app');
  const readJSON=file=>JSON.parse(fs.readFileSync(file,'utf8'));
  const pkg=readJSON(path.join(root,'package.json'));
  if(readJSON(path.join(root,'src/config/app-mode.json')).mode!=='public' || pkg.name!=='ramo' || pkg.private!==false) throw Error('Not a public Ramo checkout.');
  const appStat=fs.lstatSync(app,{throwIfNoEntry:false});
  if(appStat && (!appStat.isDirectory()||appStat.isSymbolicLink()))throw Error('Refusing to clean a linked or non-directory app path.');
  sourceCommit(root); // validate source identity and clean Git state before any removal
  if(!appStat)return; // A fresh source archive with an explicit SHA is fine.
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
  let top;
  try { top=git('rev-parse','--show-toplevel'); } catch {}
  // A source archive does not tell us whether an existing app tree is tracked.
  if(!top || path.relative(root,fs.realpathSync(top))!=='')throw Error('An existing app directory can only be cleaned in its own Git checkout. Use a fresh source directory.');
  if(git('ls-files','--','app'))throw Error('Refusing to delete tracked app files.');

  // Preflight the complete tree. Windows junctions are links too. Refuse
  // nested checkouts, mounted filesystems, and special files; don't partially
  // erase a directory and only then discover a reason to stop.
  function inspect(dir) {
    for(const name of fs.readdirSync(dir)){
      const full=path.join(dir,name), stat=fs.lstatSync(full);
      if(name.toLowerCase()==='.git' || stat.isSymbolicLink() || stat.dev!==appStat.dev ||
         (!stat.isDirectory() && !stat.isFile()))throw Error('Unsafe entry in existing app directory: '+path.relative(root,full));
      if(stat.isDirectory())inspect(full);
    }
  }
  if(appStat.dev!==fs.statSync(root).dev)throw Error('Refusing to clean a mounted app directory.');
  inspect(app);
  if(fs.readdirSync(app).length){
    try{
      const pkg=readJSON(path.join(app,'package.json'));
      if(pkg.name!=='ramo'||pkg.main!=='electron-main.cjs'||
        readJSON(path.join(app,'work/app-mode.json')).mode!=='public'||
        readJSON(path.join(app,'agent/runtime/app-mode.json')).mode!=='public'||
        fs.existsSync(path.join(app,'api-providers.json')))throw Error();
    }catch{throw Error('Existing app directory is not a recognized generated public build. Move it aside and retry.');}
  }
  fs.rmSync(app,{recursive:true}); // generated tree only; user profile and staged release are elsewhere
}
if(require.main===module)cleanPublicApp(path.resolve(__dirname,'..'));
module.exports={cleanPublicApp};
