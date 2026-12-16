import assert from 'node:assert/strict';
import {textItem,completed,unavailable,encode,event,call,result,user} from './drivers.mjs';

export async function http(c,n){
  const {api,tag,clock,int,waits}=c;
  const variant=n%16,seconds=int(3,125);
  const serverHeaders=[{'retry-after':String(seconds)},
    {'retry-after':new Date(clock.now()+seconds*1000).toUTCString()},
    {'retry-after-ms':String(seconds*1000)}][int(0,2)];
  if(variant===0){
    let count=0;
    const client=api.clientFor('demo','synthetic-qa',async url=>{
      assert.equal(url,'https://example.invalid/v1/models');
      if(++count===1)return unavailable(serverHeaders);
      return Response.json({data:[{id:tag,supported_reasoning_levels:['persistent']}]});
    },clock);
    const models=await api.catalog(client);
    assert.equal(models[0].id,tag);
    assert.deepEqual(waits,[seconds*1000]);
    assert.equal(count,2);
    return 'catalog-503';
  }
  if(variant===1){
    const group=Array.from({length:int(4,20)},()=>new api.CircuitRequest(clock.circuits,'demo'));
    for(const req of group)assert.equal(req.enter(clock.now()),0);
    for(const req of group)req.finish(clock.now(),'temporary');
    for(const req of group)assert.equal(req.enter(clock.now()),clock.now()+30000);
    assert.equal(new api.CircuitRequest(clock.circuits,'other').enter(clock.now()),0);
    clock.advance(30000);
    const probes=group.filter(req=>req.enter(clock.now())===0);
    assert.equal(probes.length,1);
    probes[0].finish(clock.now(),'success');
    for(const req of group)assert.equal(req.enter(clock.now()),0);
    return 'concurrent-503';
  }
  const [status,code,expected,stop]=[
    [503,'billing_service_error','billing'],[503,'group_balance_insufficient','group',true],
    [503,'insufficient_quota','quota',true],[503,'other','site'],[429,'rate_limit_exceeded','rate'],
    [429,'concurrency_limit','concurrency'],[401,'billing_service_error','auth',true],
    [403,'permission_denied','auth',true],[503,'billing_service_error','billing',true],
    [503,'billing_service_error','billing',true],[503,'billing_service_error','billing',true],
    [503,'no_available_accounts','upstream'],[503,'model_capacity_exceeded','capacity'],[504,'server_error','site']
  ][variant-2];
  const abort=new AbortController();
  const headers=variant===10?{'x-should-retry':'false'}:variant===12?{}:serverHeaders;
  const errors=[];
  const failCount=variant===12?6:1;
  let count=0;
  const run=api.recover({signal:abort.signal,clock,id:'demo',onWait(){if(variant===11)abort.abort()},
    onFailure:f=>errors.push(f.category)},async()=>{
    const response=await api.openResponse(async()=>++count<=failCount?
      Response.json({error:{code,message:tag}},{status,headers}):Response.json({ok:tag}),abort.signal,clock);
    return response.json();
  });
  if(stop)await assert.rejects(run,e=>variant===11?e.name==='AbortError':e.category===expected);
  else assert.deepEqual(await run,{ok:tag});
  assert.deepEqual(errors,Array(failCount).fill(expected));
  assert.equal(count,stop?failCount:2);
  if(!stop)assert.deepEqual(waits,[seconds*1000]);
  else if(variant===12){
    assert.ok(waits[0]>=2000&&waits[0]<=2500&&waits[1]>=4000&&waits[1]<=5000);
    assert.deepEqual(waits.slice(2),[30000,60000,120000]);
  }else assert.deepEqual(waits,[]);
  return [status,expected,variant===10?'forbidden':variant===11?'cancel':variant===12?'exhausted':Object.keys(headers)[0]].join('-');
}

export async function sse(c,n){
  const {api,tag,int,clock,make}=c;
  const variant=n%10;
  const prefix='废弃 '+tag;
  const head=event({type:'response.output_text.delta',delta:prefix});
  const tool=call(tag);
  const broken=[
    '', 'data: {"type":"response.compl',Buffer.from([0xe3,0x81,0xff]),
    event({type:'stream_interrupted'}),event({type:'response.failed',response:{error:{}}}),
    event({type:'error',message:'temporary'}),
    event({type:'response.function_call_arguments.delta',item_id:tool.id,delta:'{"path":'}),
    'data: [DONE]\n\n', completed([tool,{...tool,id:tool.id+'-second'}]),
    event({type:'response.output_item.done',item:tool}).repeat(2)+completed([tool])
  ][variant];
  const answer='完成 ✓ '+tag;
  const ok=event({type:'response.output_text.delta',delta:answer})+completed([textItem(answer)]);
  const sent=[],emitted=[],previews=[],commits=[];
  const r=make(tag);
  r.job.workspace='isolated-copy';r.job.tools=['filesystem'];
  const relay=api.interactiveRelay(r,{apiKey:'synthetic-qa',baseURL:'https://example.invalid/v1'},
    new AbortController().signal,{clock,request:async(url,init)=>{
      sent.push(init.body.toString());
      const bytes=sent.length===1?Buffer.concat([Buffer.from(head),Buffer.from(broken)]):Buffer.from(ok);
      return new Response(new ReadableStream({start(controller){
        let i=0;
        if(sent.length===1){controller.enqueue(Buffer.from(head));i=Buffer.byteLength(head)}
        while(i<bytes.length){const k=int(1,12);controller.enqueue(bytes.subarray(i,i+k));i+=k}
        controller.close();
      }}));
    },preview:s=>previews.push(s),committed:(i,o)=>commits.push(o)});
  const request=encode({model:'sim',reasoning:{effort:'high'},stream:true,
    tools:[{name:'read_file',type:'function'}],input:[user(tag),result(tag,'已保存')]});
  const run=relay(request,s=>emitted.push(s));
  if(variant>=8){
    // Check the intended duplicate, not an unrelated denial or a previous turn's call ID.
    await assert.rejects(run,variant===8?/重复工具调用编号/:/重复输出项事件/);
    assert.equal(sent.length,1);
    assert.deepEqual(commits,[]);
    assert.ok(emitted.every(x=>x.startsWith(':')));
  }else{
    await run;
    assert.deepEqual(sent,[sent[0],sent[0]]);
    assert.deepEqual(commits,[[textItem(answer)]]);
    assert.equal(r.summary,answer);
    assert.equal(r.meter.retries,1);
    assert.equal(emitted.filter(x=>x.includes('response.completed')).length,1);
  }
  assert.ok(previews.includes(prefix));
  assert.ok(!emitted.join('').includes(prefix));
  return ['eof','json','utf8','interrupt','failed','error','tool-half','done-only','duplicate-call','duplicate-done'][variant];
}
