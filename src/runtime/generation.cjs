'use strict';
// Interactive thinking is binary. Both modes leave output length to the model
// and its context window; Ramo does not impose an effort-based response cap.
const OUTPUT_TOKENS=98304; // Default for separate structured/background jobs only.
function thinkingMode(value){return value==='off'?'off':'on';}
function piThinking(value){return thinkingMode(value);}
function requestPolicy(payload,value){const mode=thinkingMode(value);return {...payload,max_tokens:-1,chat_template_kwargs:{...payload.chat_template_kwargs,enable_thinking:mode!=='off'},ramo_work_mode:mode};}
// Basalt rejects max_tokens -1: it reads it as an "answer-room auto" cap of a
// million tokens, which can never fit its context, and the turn dies with an
// empty answer. Give it the actual room left instead (prompt + margin).
function answerRoom(context,projectedInput,margin=2048){const size=Math.max(1024,Number(context)||0),used=Math.max(0,Number(projectedInput)||0);
  // The projected input is an estimate and can undershoot the server's
  // tokenizer by a quarter on tool-heavy JSON; reserve 10% of the window on top
  // of the fixed margin so prompt + output cannot cross the real limit.
  const safety=Math.max(margin,Math.ceil(size*0.1));
  return Math.max(256,Math.floor(size-used-safety));}
function compactionPolicy(context=65536){const size=Math.max(1024,Number(context)||65536);const reserveTokens=Math.max(1024,Math.min(Math.floor(size*0.4),Math.max(8192,Math.floor(size/3))));return {enabled:true,reserveTokens,keepRecentTokens:Math.min(8192,Math.floor(size/8))};}
module.exports={OUTPUT_TOKENS,thinkingMode,piThinking,requestPolicy,answerRoom,compactionPolicy};
