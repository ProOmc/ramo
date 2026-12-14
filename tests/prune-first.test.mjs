import test from 'node:test';
import assert from 'node:assert/strict';
import { pruneOldToolResults } from '../build/kernel-wire.js';

const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const sys={role:'system',content:'sys',timestamp:1};
const user={role:'user',content:'first',timestamp:1};
const asst={role:'assistant',provider:'ramo',model:'m',usage,stopReason:'stop',timestamp:1,content:[{type:'text',text:'answer'}]};
function tool(id,text){return {role:'toolResult',toolCallId:id,toolName:'read',content:[{type:'text',text}],isError:false,timestamp:1};}
const text=(m)=>m.content?.[0]?.text??m.content??'';
const STUB='[Old tool output cleared to save context space]';

test('prune-first: long middle results stubbed; head/tail protected; short untouched; last 3 kept', () => {
  const messages=[sys,user,asst,tool('a','x'.repeat(1000)),tool('b','short'),tool('c','y'.repeat(1000)),tool('d','z'.repeat(1000)),tool('e','w'.repeat(1000))];
  const toolKeepFrom=messages.length-3;
  const out=pruneOldToolResults(messages,toolKeepFrom);
  assert.equal(text(out[0]),'sys');
  assert.equal(text(out[1]),'first');
  assert.equal(text(out[2]),'answer');
  assert.ok(text(out[3]).startsWith(STUB),'long middle pruned to descriptive stub');
  assert.ok(text(out[3]).includes('read')&&/\(id: out_[0-9a-f]+\)/.test(text(out[3]))&&text(out[3]).includes('recall_tool_output'),'stub carries tool name, id and recall hint');
  assert.equal(text(out[4]),'short','short middle untouched');
  assert.equal(text(out[5]),'y'.repeat(1000),'last 3 kept');
  assert.equal(text(out[6]),'z'.repeat(1000),'last 3 kept');
  assert.equal(text(out[7]),'w'.repeat(1000),'last 3 kept');
  assert.equal(messages[3].content[0].text.length,1000,'input transcript not mutated');
});
