import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveRoutes } from './live-routes.mjs';
import { openStore } from './store.mjs';

test('history result is only a turn tool response; timezone and current context stay scoped', async t => {
  const wire = [], contexts = [];
  const model = 'fixture';
  const routes = createLiveRoutes({baseURL:'https://fixture.example/v1',model,apiKey:'test-only',
    personalMemory:{listTools:()=>[],surface:()=>null},
    historySearch:async (args,context) => {
      contexts.push(context);
      assert.equal(args.start_time,'2025-01-02');
      return {mode:'time',hits:[{source:'export',thread:'fixture-archive',start_time:'2025-01-02 08:30',end_time:'2025-01-02 08:30',
        timezone:'Asia/Singapore',messages:[{id:99,role:'user',text:'虚构展签',file:'fixture.json',pointer:'/0'}]}]};
    }, fetchImpl:async (_,opts) => {
      const body = JSON.parse(opts.body);
      wire.push(body);
      const call = body.messages.at(-1).role === 'user' && body.messages.at(-1).content.includes('查昨日');
      const delta = call ? {tool_calls:[{id:'fixture-call',type:'function',function:{name:'verbatim_search',arguments:'{"start_time":"2025-01-02"}'}}]} : {content:'完成'};
      return new Response('data: '+JSON.stringify({choices:[{delta,finish_reason:call?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
    }});
  const store = openStore(':memory:',{models:routes.active('mock').models,complete:routes.complete,
    modelsForRoute:id=>routes.active(id).models,unifiedRecall:()=>true,embedder:false});
  t.after(()=>store.close());
  routes.select(store,{route:'gemini',model});
  routes.setMemorySource(store,{route:'gemini',source:'personal'});
  await store.send({requestId:'sample-one',text:'你好'});
  const result=await store.send({requestId:'sample-two',text:'查昨日',environment:{timestamp:'2025-01-03T01:00:00Z',zone:'Asia/Singapore'}});
  assert.equal(result.messages.at(-1).meta.memoryTool.hits[0].messages[0].pointer,'/0');
  await store.regenerate({requestId:'fixture-regenerate',id:result.messages.at(-1).id});
  assert.equal(contexts.length,1);
  assert.deepEqual(contexts[0].excludeIds.slice(0,2),[1,2]);
  assert.equal(contexts[0].timezone,'Asia/Singapore');
  assert.deepEqual(wire[0].messages[0],wire.at(-1).messages[0]);
  assert.ok(wire.at(-1).messages.some(m=>m.role==='tool' && m.content.includes('虚构展签')));
  assert.ok(wire.every(body=>body.messages.filter(m=>m.role!=='tool').every(m=>!m.content?.includes('虚构展签'))));
});
