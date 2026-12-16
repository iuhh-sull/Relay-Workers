import assert from 'node:assert/strict';
import {encode,user,textItem,completed} from './drivers.mjs';

export function privacy({api,tag,int,digest,clock},n){
  const email=tag+'@example.invalid';
  const address='C:\\Users\\'+tag+'\\file.txt';
  const source=n%3;
  const value=source===2?address:email;
  const req={input:[source===0?user(value):{type:'function_call_output',output:value}]};
  const inspected=api.inspectPayload(req,false,'');
  assert.equal(inspected.blocked,source!==0);
  if(!source)assert.ok(!req.input[0].content.includes(value));
  assert.ok(!api.clean(value).includes(tag));
  const assistant_id=tag,expiresAt=clock.now()+int(10,3000);
  const scope={project:tag,provider:'demo',source:'file',tool:'filesystem',operation:'read',purpose:'review',
    resource:'doc-'+int(1,90),digest};
  const {permissionAction,localPermissionAction,checkPermission}=api.policy;
  const application={assistant_id,scope,expiresAt,op:'request',operationId:'submit',expectedVersion:0};
  const requested=permissionAction(application);
  assert.equal(checkPermission(tag,scope).allowed,false);
  const approve={op:'approve',assistant_id,id:requested.item.id,operationId:'confirm',expectedVersion:1};
  assert.throws(()=>permissionAction(approve),/本人/);
  const approved=localPermissionAction(approve);
  assert.deepEqual(localPermissionAction(approve),approved);
  assert.equal(checkPermission(tag,scope).allowed,true);
  const field=Object.keys(scope)[n%8];
  const diff=field==='digest'?'a'.repeat(64):scope[field]+'-changed';
  assert.equal(checkPermission(tag,{...scope,[field]:diff}).allowed,false);
  assert.equal(checkPermission(tag+'-2',scope).allowed,false);
  if(n%2)clock.advance(expiresAt-clock.now());
  else localPermissionAction({...approve,op:'revoke',operationId:'cancel',expectedVersion:2});
  assert.equal(checkPermission(tag,scope).allowed,false);
  return field+(n%2?'-expires':'-revoked');
}

export async function config({api,tag,int,clock},n){
  const {configAction}=api.policy;
  const effort=['persistent','ultra','xhigh','max'][int(0,3)];
  const payload={op:'create',assistant_id:tag,operationId:'save',values:{model:'sim',model_reasoning_effort:effort},expectedVersion:0};
  const saved=configAction(payload);
  assert.equal(saved.runtime.model_reasoning_effort,effort);
  const job=api.jobInput.parse({assistant_id:tag,task:tag,classification:'public',approved_providers:['demo']});
  const snapshot=api.resolveJobConfig(job,'demo');
  assert.equal(snapshot.job.effort,effort);
  const updated={...payload,op:'set',operationId:'new',values:{model_reasoning_effort:'low'}};
  assert.throws(()=>configAction(updated),/版本/);
  configAction({...updated,expectedVersion:1});
  assert.equal(snapshot.job.effort,effort);
  const restored=configAction({op:'rollback',version:1,assistant_id:tag,expectedVersion:2,operationId:'undo'});
  assert.equal(restored.runtime.model_reasoning_effort,effort);
  const r=api.create(crypto.randomUUID(),job,'demo',new Map());
  assert.equal(r.job.effort,effort);
  const k=n%4;
  if(k<2){
    let calls=0,commits=0;
    const relay=api.interactiveRelay(r,{apiKey:'synthetic-qa',baseURL:'https://example.invalid/v1'},new AbortController().signal,{
      clock,request:async()=>{
        calls++;
        return new Response(completed([textItem(tag)],{reasoning:{effort:'medium'}}));
      },committed(){commits++}});
    const sending=relay(encode({model:'sim',stream:true,reasoning:{effort:k===0?'medium':effort},input:[user(tag)]}));
    if(k)await sending;else await assert.rejects(sending,/强度/);
    assert.equal(calls,k);assert.equal(commits,k);
    if(k)assert.deepEqual([r.meter.sent_effort,r.meter.effort,r.meter.effort_conflict],[effort,'medium',true]);
  }else if(k===2){
    assert.throws(()=>api.checkEffort(effort,effort,['low','medium']),/未声明/);
    api.checkEffort(effort,effort,['low',effort]);
  }else{
    const body={reasoning:{experimental:{persistent:{deadline:'24h'}}},tools:[{type:'clock'}]};
    api.checkSdkReasoning(body);
    body.reasoning.effort=effort;
    assert.throws(()=>api.checkSdkReasoning(body),/24h/);
  }
  return ['cli-conflict','reported-conflict','catalog-conflict','persistent-sdk'][k]+'-'+effort;
}
