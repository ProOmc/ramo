'use strict';

function childExited(child) {
  return !child?.pid || child.exitCode != null || child.signalCode != null;
}

function waitForChildExit(child, ms) {
  if (childExited(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = exited => {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(childExited(child)), ms);
    child.once('exit', onExit);
  });
}

async function bounded(work, ms) {
  let timer;
  try { return await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}

module.exports = { childExited, waitForChildExit, bounded };
