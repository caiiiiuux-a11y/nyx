import assert from 'node:assert/strict';
import test from 'node:test';
import {openStore} from './store.mjs';
import {createLiveRoutes} from './live-routes.mjs';
import {summaryLead} from './usage.mjs';

test('multiple cards keep stable order, are scoped per window and a retry keeps the original instructions', async t => {
  const requests = [];
  let fail = true;
  const store = openStore(':memory:', {archiveRecall:false,resumePendingOnRead:false,complete(input) {
    requests.push(input);
    if (fail) { fail = false; throw Error('fixture'); }
    return {text:'ok'};
  }});
  t.after(() => store.close());
  const add = text => store.changeInstruction({action:'save',title:text,group:'测试',text}).items.at(-1).id;
  const a = add('模式甲'), b = add('模式乙');
  const toggle = (id,enabled) => store.changeInstruction({action:'toggle',id,enabled});
  toggle(b,true); toggle(a,true);
  const draft = {text:'One',requestId:'1'};
  await assert.rejects(store.send(draft));
  toggle(a,false);
  await store.send(draft);
  assert.match(requests[1].messages[0].content,/模式甲\n\n模式乙/);
  assert.deepEqual(requests[1].messages,requests[0].messages);
  await store.send({text:'Two',requestId:'2'});
  assert.doesNotMatch(requests.at(-1).messages[0].content,/模式甲/);
  const next = store.createWindow({sourceThread:'window'}).window.id;
  assert.ok(store.instructions(next).items.every(item => !item.enabled));
  store.changeInstruction({action:'renameGroup',oldGroup:'测试',group:'一起读书'});
  assert.ok(store.instructions(next).items.every(item => item.group === '一起读书'));
  store.changeInstruction({action:'delete',id:a});
  assert.deepEqual(store.instructions(next).items.map(item => item.id), [b]);
});

test('manual compaction keeps six recent originals, freezes summary, scopes routes and guards concurrent writes', async t => {
  const requests = [];
  const store = openStore(':memory:',{models:['fixture'],modelsForRoute:()=>['fixture'],archiveRecall:false,
    complete(input) { requests.push(input); return {text:input.summaryOnly?'早期话题摘要':'答复'}; }});
  t.after(() => store.close());
  for (let i=1;i<=8;i++) await store.send({requestId:'s'+i,text:'原文'+i});
  assert.equal(requests.filter(r=>r.summaryOnly).length,0);
  const initial = store.summary();
  const compact = {...initial,action:'compact'};
  const [success, stale] = await Promise.allSettled([store.changeSummary(compact),store.changeSummary(compact)]);
  assert.equal(stale.reason.status,409);
  assert.equal(success.value.keptRounds,6);
  assert.equal(success.value.eligibleRounds,0);
  const prompt=requests.at(-1).messages.at(-1).content;
  assert.match(prompt,/原文1/); assert.match(prompt,/原文2/); assert.doesNotMatch(prompt,/原文3/);
  assert.equal(store.contextPreview().rounds,6);
  const edited = await store.changeSummary({...success.value,action:'save',text:'人工校对'});
  await store.send({requestId:'s9',text:'继续'});
  const messages=requests.at(-1).messages;
  assert.equal(messages[1].content,summaryLead);
  assert.equal(messages[2].content,'人工校对');
  assert.equal(messages[3].content,'原文3');
  assert.equal(messages.at(-2).content,'答复');
  assert.equal(messages.length,16);
  assert.equal((await store.history()).messages.length,18);
  store.selectModel({route:'other',model:'fixture'});
  assert.equal(store.summary().summary,'');
  await assert.rejects(store.changeSummary({...edited,action:'clear'}),{status:409});
  store.selectModel({route:'mock',model:'fixture'});
  await store.changeSummary({...edited,action:'clear'});
  assert.equal(store.contextPreview().rounds,9);
});

test('live summary request uses selected route with no recall, tools or wake and a bounded completion',async () => {
  let body;
  const model='openai/gpt-5.6';
  const routes=createLiveRoutes({baseURL:'https://fixture.example/v1',apiKey:'fixture-key',model,
    fetchImpl:async(url,options) => {
      body=JSON.parse(options.body);
      return new Response('data: '+JSON.stringify({model,choices:[{delta:{content:'已压缩'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
    }});
  const messages=[{role:'system',content:'摘要'},{role:'user',content:'合成对话'}];
  assert.equal((await routes.complete({model,route:'gemini',thread:'sample',summaryOnly:true,messages,contextBudget:8192},{})).text,'已压缩');
  assert.deepEqual(body.messages,messages);
  assert.equal(body.max_completion_tokens,1536);
  assert.equal(body.max_tokens,undefined);
  assert.equal(body.tools,undefined);
});
