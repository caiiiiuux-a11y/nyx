import assert from 'node:assert/strict';
import test from 'node:test';
import {completeOmbreTurn} from './ombre-tools.mjs';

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
      const data=JSON.parse(m.content);assert.equal(data.hits.length,5);assert.ok(m.content.length<1600);
    }
    assert.equal(input.tools.length,0);
    return {text:'合成最终答复'};
  },{messages:[{role:'system',content:'相同前缀'},{role:'user',content:'测试'}]},[],()=>assert.fail(),{
    read:()=>records.map(receipt=>({name:receipt.receipt.name,receipt})),claim:()=>assert.fail()
  });
  assert.equal(count,1);
  assert.equal(result.memoryTools[1].hits[0].messages[0].text,excerpt+'0');
});
