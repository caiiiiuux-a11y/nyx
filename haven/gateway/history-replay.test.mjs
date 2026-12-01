import assert from 'node:assert/strict';
import test from 'node:test';
import {completeOmbreTurn} from './ombre-tools.mjs';
import {estimatedUsage} from './usage.mjs';

test('replay keeps parallel Gemini calls together and returns a compact set of all history hits',async()=>{
  const excerpt='合成正文'.repeat(300);
  const hits=Array.from({length:5},(_,i)=>({source:'export',start_time:'2026-02-01',messages:[{role:'user',text:excerpt+i}]}));
  const records=['breath_search','verbatim_search','verbatim_search','breath_search'].map((name,i)=>({
    call:{name,id:'tool-'+i,arguments:{query:'sample'},...(i%2===0 && {thoughtSignature:'fake-signature'})},
    receipt:{name,status:'ok',...(name==='verbatim_search' && {hits})},
    evidence:name==='verbatim_search'?{mode:'hybrid',hits}:{result:'fixture'}
  }));
  let count=0;
  const result=await completeOmbreTurn(async input=>{
    count++;
    assert.deepEqual(input.messages.filter(m=>m.role==='assistant').map(m=>m.toolCalls.length),[2,2]);
    const tools=input.messages.filter(m=>m.role==='tool');
    assert.equal(tools.length,4);
    for(const m of tools.filter(m=>m.name==='verbatim_search')){
      const data=JSON.parse(m.content);assert.equal(data.hits.length,5);assert.ok(m.content.length<3800);
    }
    assert.equal(input.tools.length,0);
    return {text:'合成最终答复'};
  },{messages:[{role:'system',content:'相同前缀'},{role:'user',content:'测试'}]},[],()=>assert.fail(),{
    read:()=>records.map(receipt=>({name:receipt.receipt.name,receipt})),claim:()=>assert.fail()
  });
  assert.equal(count,1);
  assert.equal(result.memoryTools[1].hits[0].messages[0].text,excerpt+'0');
});

test('replay keeps the matching sentence centered and gives time-only searches the wider window',async()=>{
  const matched='命中句子里有蓝色纸船。';
  const body='无关前文。'.repeat(400)+matched+'无关后文。'.repeat(400);
  const records=['lexical','time'].map((mode,i)=>({
    call:{name:'verbatim_search',id:'fixture-'+i,arguments:{}},
    receipt:{name:'verbatim_search',status:'ok'},
    evidence:{mode,hits:[{source:'export',start_time:'2026-02-01',messages:[{role:'user',text:body}]}]}
  }));
  await completeOmbreTurn(async input=>{
    const contents=input.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
    assert.ok(contents[0].hits[0].text.includes(matched));
    assert.ok(contents[1].hits[0].text.includes(matched));
    const normalSize=Array.from(contents[0].hits[0].text).length;
    const timeSize=Array.from(contents[1].hits[0].text).length;
    assert.ok(normalSize >= 2400 && normalSize <= 3050);
    assert.ok(timeSize > normalSize);
    assert.ok(timeSize <= 3600);
    return {text:'完成'};
  },{messages:[{role:'system',content:'fixture'},{role:'user',content:'查找'}]},[],()=>assert.fail(),{
    read:()=>records.map(record=>({name:record.receipt.name,receipt:record})),claim:()=>assert.fail()
  });
});

test('tight replay budget keeps a late keyword in a long unpunctuated match',async()=>{
  const keyword='紫色玻璃鲸';
  const body='前文内容'.repeat(1400)+keyword+'后续内容'.repeat(1400);
  const record={call:{name:'verbatim_search',id:'late-match',arguments:{query:'',keywords:[keyword]}},
    receipt:{name:'verbatim_search',status:'ok'},evidence:{mode:'lexical',hits:[{source:'export',start_time:'2026-02-01',messages:[{role:'user',text:body}]}]}};
  const request={messages:[{role:'system',content:'fixture'},{role:'user',content:'查找'}],contextBudget:500};
  await completeOmbreTurn(async input=>{
    const tool=input.messages.find(m=>m.role==='tool');
    assert.ok(tool.content.includes(keyword));
    assert.ok(estimatedUsage(input.messages).estimatedInputTokens <= request.contextBudget);
    return {text:'完成'};
  },request,[],()=>assert.fail(),{
    read:()=>[{name:record.receipt.name,receipt:record}],claim:()=>assert.fail()
  });
});
