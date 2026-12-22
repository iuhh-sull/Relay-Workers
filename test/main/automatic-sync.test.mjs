import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setImmediate as tick} from 'node:timers/promises';
import {fixture} from '../qa/fixture.mjs';

test('queued auto message waits for the live copy, refreshes sleeping copies and skips private files',async t=>{
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {requestAgentMessage,takeAgentMessages} from './src/application/agent-message.ts';
  export {messageSyncGate,messageSyncResult,applyWorkspaceSync} from './src/runtime/workspace-sync.ts';
 `);
 t.after(f.close);
 const a=f.api,folder=fs.mkdtempSync(path.join(import.meta.dirname,'auto-sync-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 const put=(name,text)=>fs.writeFileSync(path.join(folder,name),text);
 put('seed.txt','seed');
 put('.relayignore','excluded.txt\n');
 const {job_id:id}=a.prepareRun({folder,task:'check files'});
 const read=()=>a.read(id);
 const send=text=>a.requestAgentMessage(read(),text,randomUUID(),undefined,randomUUID());
 const ready=a.messageSyncGate();
 function claim(){
  let result;
  a.takeAgentMessages(randomUUID(),({r,mid,delivery,permitted})=>{
   if(!ready(r,mid))return false;
   result=a.claimMessage(id,r.generation??0,r.event,delivery,false,permitted);
   return !!result;
  });
  return result;
 }
 const r=read();
 r.status='answered';r.pid=process.pid;
 r.context.toolRuntime={terminal:'desk',workspaceSync:2};
 a.persist(r);
 const base=a.snapshot(read());
 put('seed.txt','new host version');
 put('part-a.py','a');
 put('.env','private');
 put('secret.txt','-----BEGIN PRIVATE KEY-----');
 put('check.py','password="demo123"');
 put('excluded.txt','ignored');
 const one=send('Read the first addition');
 assert.equal(claim(),undefined);
 await tick();
 assert.equal(claim(),undefined);
 assert.equal(a.messageSyncResult(id,one.message_id).state,'queued');
 const added=[];
 await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'test',ask:async q=>{
  if(q.name==='seed.txt'){
   assert.match(q.previous_sha256,/^[a-f0-9]{64}$/);
   return {ok:true,refreshed:true,next:Buffer.from(q.data,'base64').length};
  }
  added.push(q.name);
  return {ok:true,added:true,next:Buffer.from(q.data,'base64').length};
 },addInputs:()=>{}});
 assert.deepEqual(added,['part-a.py']);
 assert.equal(a.messageSyncResult(id,one.message_id).refreshed,1);
 assert.ok(a.messageSyncResult(id,one.message_id).review_required>=1);
 assert.doesNotMatch(JSON.stringify(a.messageSyncResult(id,one.message_id)),/demo123|check\.py/);
 assert.equal(a.snapshot(read()).has('check.py'),false);
 assert.equal(Buffer.concat([...base.get('seed.txt').chunks()]).toString(),'new host version');
 assert.equal(a.snapshot(read()).get('seed.txt').toString(),'new host version');
 assert.equal(a.messageSyncResult(id,one.message_id).state,'done');
 a.settleMessage(id,claim().delivery_id,'accepted');

 // The local policy can change while a command holds the live copy.
 put('waiting.py','wait');
 const pending=send('Check the queued file');
 assert.equal(claim(),undefined);
 await tick();
 assert.equal(a.messageSyncResult(id,pending.message_id).state,'queued');
 put('.relayignore','excluded.txt\nwaiting.py\n');
 await a.applyWorkspaceSync(read(),base,{syncCheckpoint:'test',ask:async q=>{added.push(q.name)}});
 assert.equal(a.messageSyncResult(id,pending.message_id).state,'failed');
 assert.deepEqual(added,['part-a.py']);
 assert.equal(a.snapshot(read()).has('waiting.py'),false);
 a.settleMessage(id,claim().delivery_id,'accepted');
 put('.relayignore','excluded.txt\n');
 fs.unlinkSync(path.join(folder,'waiting.py'));

 const sleeping=read();
 sleeping.status='sleeping';sleeping.pid=undefined;sleeping.context.restorable=true;
 a.persist(sleeping);
 put('part-b.py','b');
 const two=send('Read the second addition');
 assert.equal(claim(),undefined);
 await tick();
 assert.equal(a.snapshot(read()).get('part-b.py').toString(),'b');
 assert.equal(a.messageSyncResult(id,two.message_id).added,1);
 a.settleMessage(id,claim().delivery_id,'accepted');

 fs.renameSync(folder,folder+'-gone');
 try{
  const three=send('Continue using the copy');
  assert.equal(claim(),undefined);
  await tick();
  assert.equal(a.messageSyncResult(id,three.message_id).state,'failed');
  assert.ok(claim());
 }finally{fs.renameSync(folder+'-gone',folder)}
});
