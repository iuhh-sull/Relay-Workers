import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const sources=`
 export {localSites} from './src/application/sites.ts';
 export * from './src/context/index.ts';
 export * from './src/context/native.ts';
 export * from './src/context/continuity.ts';
 export * from './src/config/runtime.ts';
`;
async function setup(t){
 const saved=globalThis.fetch;
 const f=await fixture(sources),a=f.api;
 t.after(()=>{f.close();globalThis.fetch=saved});
 const list=()=>a.localSites({op:'list'});
 const save=(continuity,provider='demo')=>a.localSites({op:'save',operation_id:randomUUID(),expected_hash:list().hash,
  provider,policy:{continuity}});
 const job=(continuity,provider='demo',cli)=>a.create(randomUUID(),a.jobInput.parse({
  provider,approved_providers:[provider],task:'公开试算',classification:'public',continuity,cli
 }),provider,new Map());
 return {a,job,save,list};
}

test('登记默认关闭，启用只改本站，单次任务覆盖，原快照及独立并发不变',async t=>{
 const {a,job,save,list}=await setup(t);
 const signup=(provider,continuity)=>a.localSites({op:'register',operation_id:randomUUID(),expected_hash:list().registry_hash,
  provider,baseURL:'https://'+provider+'.example.org/v1',model:'test',continuity});
 signup('normal');signup('free',{enabled:true});
 assert.equal(a.continuityDefaults('xingchi').enabled,true);
 assert.equal(a.continuityDefaults('keyruo').enabled,true);
 assert.equal(job(undefined,'normal').context.configSnapshot.continuity.enabled,false);
 assert.equal(job(undefined,'free').context.configSnapshot.continuity.enabled,true);
 const original=job();save({enabled:true,threshold:7,native:'custom',native_tokens:4096,native_scope:'total',native_post_turn_percent:80});
 assert.equal(list().sites.find(s=>s.provider==='demo').pool,'independent');
 const first=job(),custom=job({enabled:false,native:'default',native_post_turn_percent:0,native_scope:'body_after_prefix'});
 assert.equal(first.context.threshold,7);
 assert.equal(first.context.configSnapshot.cli.model_auto_compact_token_limit,4096);
 assert.deepEqual(custom.context.configSnapshot.cli,{model_auto_compact_token_limit_scope:'body_after_prefix',model_post_turn_compact_threshold_percent:0});
 assert.equal(job(undefined,'demo',{model_auto_compact_token_limit:1234}).context.configSnapshot.cli.model_auto_compact_token_limit,1234);
 save({enabled:false});
 assert.equal(a.read(first.id).context.configSnapshot.continuity.enabled,true);
 for(const item of [custom,original,job()]){
  item.context.window=1000;item.context.tokens=300;item.context.capacity=100;
  item.context.providerLimit=10;item.meter.turns=8;
  assert.equal(a.shouldRollover(item),false);
 }
 for(const c of [{native:'custom'},{native_tokens:123},{native_tokens:0,native:'custom'},{threshold:0},{idle_minutes:-1},{native_post_turn_percent:101}])
  assert.throws(()=>save(c));
});

test('交互、占用、站点余量和提醒分别生效，零余量、关闭与小阈值不会回到默认值',async t=>{
 const {a,job}=await setup(t);
 const r=job({enabled:true,threshold:4,prepare:false,remind_at:2,verify_at:3,provider:false,tokens:false,fallback:false});
 r.context.tokens=80000;r.context.capacity=90000;r.context.providerLimit=4;r.meter.turns=4;
 for(let i=1;i<=4;i++){
  a.recordInteractions(r,[],[{type:'message',content:'回应'}]);
  assert.equal(a.shouldRollover(r),i===4);
  assert.equal(!!r.context.reminder,i>=2);
  assert.equal(r.context.checkedAt,i>=3?3:undefined);
  assert.equal(r.context.prepared,undefined);
 }
 assert.equal(a.automaticHandoff(r),false);
 const p=job({enabled:true,interactions:false,tokens:false,provider_reserve:0});
 p.context.window=500;p.context.providerLimit=8;p.meter.turns=7;
 assert.equal(a.shouldRollover(p),false);
 p.meter.turns++;assert.equal(a.shouldRollover(p),true);
 const u=job({enabled:true,interactions:false,token_ratio:1,provider:false});
 u.context.capacity=100;u.context.tokens=99;assert.equal(a.shouldRollover(u),false);
 u.context.tokens=100;assert.equal(a.shouldRollover(u),true);
});

test('CLI 压缩回包必须对应本轮历史，文字仿冒、重复、旧世代均不能重置计数',async t=>{
 const {a,job}=await setup(t),r=job();
 const item=content=>({role:'user',content});
 const meta=a.nativeRequest({client_metadata:{'x-codex-turn-metadata':JSON.stringify({request_kind:'compaction',compaction:{trigger:'manual'}})}});
 assert.equal(a.nativeRequest({input:[item('/compact')]}),undefined);
 const prefix='Another language model started to solve this problem\n';
 const summary=[{type:'message',role:'assistant',content:'概要'}];
 a.recordInteractions(r,[item('原请求')],[]);
 assert.throws(()=>a.receivedSummary(r,meta,[...summary,{type:'function_call'}]));
 a.receivedSummary(r,meta,summary);
 assert.equal(a.nativeHistory(r,[item(prefix+'不相符')]),-1);
 assert.equal(a.nativeHistory({...r,generation:1},[item(prefix+'概要')]),-1);
 const messages=[item('原请求'),item(prefix+'概要'),item('继续工作')];
 a.recordInteractions(r,messages,[]);
 a.recordInteractions(r,messages,[]);
 assert.equal(r.interactions,2);assert.equal(r.meter.compactions,1);assert.equal(r.context.window,1);
 assert.equal(r.context.latestUser,'继续工作');
});
