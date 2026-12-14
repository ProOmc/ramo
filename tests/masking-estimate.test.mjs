import test from 'node:test';
import assert from 'node:assert/strict';
import { toWireMessages, estimatePromptTokens } from '../build/kernel-wire.js';

const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};

function transcript(text) {
  const tool=(id)=>({role:'toolResult',toolCallId:id,toolName:'web_search',content:[{type:'text',text}],isError:false,timestamp:Date.now()});
  return [
    {role:'system',content:'sys',timestamp:Date.now()},
    {role:'user',content:'Qwen4-35B-A3B routes',timestamp:Date.now()},
    {role:'assistant',provider:'ramo',model:'m',usage,stopReason:'toolUse',timestamp:Date.now(),content:[
      {type:'thinking',thinking:'x'.repeat(1000),thinkingSignature:'reasoning_content'},
      {type:'toolCall',id:'c0',name:'web_search',arguments:{query:'y'.repeat(1000),fresh:true}},
    ]},
    tool('c1'),tool('c2'),tool('c3'),tool('c4'),
  ];
}

test('masking estimate counts thinking and tool-call arguments', () => {
  const msgs=transcript('z'.repeat(100));
  const withoutThinking={...msgs[2],content:[{type:'toolCall',id:'c0',name:'web_search',arguments:{}}]};
  assert.ok(estimatePromptTokens(msgs) > estimatePromptTokens([...msgs.slice(0,2),withoutThinking,...msgs.slice(3)]));
  assert.ok(estimatePromptTokens(msgs) > 500);
});

test('masking threshold unchanged 0.7 and keeps last 3 tool results', () => {
  const msgs=transcript('z'.repeat(20000));
  const wire=toWireMessages(msgs,1000);
  const masked=wire.filter((m)=>m.role==='tool'&&(String(m.content).startsWith('[Observation masked:')||String(m.content).startsWith('[Old tool output cleared to save context space')));
  assert.equal(masked.length,1,'only tool results older than last 3 masked');
  const tools=wire.filter((m)=>m.role==='tool');
  assert.equal(tools.length,4);
  assert.ok(!String(tools[1].content).startsWith('[Observation masked:'));
  assert.ok(!String(tools[2].content).startsWith('[Observation masked:'));
  assert.ok(!String(tools[3].content).startsWith('[Observation masked:'));
});

test('no masking below 70% estimated threshold', () => {
  const msgs=transcript('short');
  const wire=toWireMessages(msgs,100000);
  assert.equal(wire.filter((m)=>m.role==='tool'&&String(m.content).startsWith('[Observation masked:')).length,0);
});
