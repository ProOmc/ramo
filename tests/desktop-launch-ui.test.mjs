import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { managerBounds } = require('../src/native/desktop-window-ui.cjs');
const { modelActionError } = require('../src/native/models-ui.js');
const text = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('advanced manager opens entirely within the main window display, even on a smaller secondary monitor', () => {
  const monitor = { x:-800, y:35, width:800, height:540 };
  const parent = { x:-940, y:-43, width:900, height:400 };
  const rect = managerBounds(monitor, parent);
  assert.ok(rect.x >= monitor.x && rect.x + rect.width <= monitor.x + monitor.width);
  assert.ok(rect.y >= monitor.y && rect.y + rect.height <= monitor.y + monitor.height);
  assert.ok(rect.minWidth <= rect.width && rect.minHeight <= rect.height);
  assert.deepEqual(managerBounds({x:0,y:0,width:1920,height:1040},{x:362,y:160,width:1100,height:750}),
    {x:442,y:165,width:940,height:740,minWidth:520,minHeight:390});
});

test('model manager maps native errors to safe, usable next steps', () => {
  assert.match(modelActionError(new Error(`Error invoking remote method 'ramo:models:wake': Error: model "" not found`)), /Choose an installed model/);
  assert.match(modelActionError(new Error('connect ECONNREFUSED to test:1234')), /Refresh status/);
  assert.match(modelActionError(new Error('No backend: C:\\private\\example.exe')), /advanced details for logs/);
  assert.doesNotMatch(modelActionError(new Error('No backend: C:\\private\\example.exe')), /private|Error invoking|backend/);
});

test('lightweight startup status can paint before the workspace script and gives a retry on load failure', () => {
  let attached = [], frames = [], listeners = {}, buttonHandlers = {};
  const nodes = { p:{textContent:''}, h1:{textContent:''}, button:{hidden:true, addEventListener:(type,fn)=>buttonHandlers[type]=fn}, '.startup-indicator':{hidden:false} };
  const screen = {isConnected:true, querySelector:key=>nodes[key]};
  let reloaded = false;
  vm.runInNewContext(text('src/native/start-workspace.js'), {
    window:{setTimeout:fn=>{listeners.slow=fn;}, addEventListener:(type,fn)=>{listeners[type]=fn;}},
    document:{getElementById:()=>screen, body:{append:node=>attached.push(node)}, createElement:()=>({addEventListener(type,fn){this[type]=fn;}})},
    location:{reload(){reloaded=true;}},
    requestAnimationFrame:fn=>frames.push(fn),
  });
  assert.deepEqual(attached, []);
  frames.shift()();
  assert.deepEqual(attached, []);
  frames.shift()();
  assert.equal(attached[0].src, './renderer.js');
  listeners.slow();
  assert.match(nodes.p.textContent,/first launch/i);
  attached[0].error();
  assert.match(nodes.h1.textContent,/couldn’t open/);
  assert.equal(nodes.button.hidden, false);
  buttonHandlers.click();
  assert.equal(reloaded, true);
});
