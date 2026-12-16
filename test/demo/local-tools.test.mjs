import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {desk,sandbox,until,mcp} from './helpers.mjs';

async function fixture(t){
 const home=sandbox(t);
 const {post,server,stop,state}=await desk(t,home);
 const op=(action,params={},status=200)=>post('action',{action,...params},status);
 const local=(name,params,status)=>op('local_'+name,params,status);
 const assistant_id='default',project='sandbox-demo',provider='xingchi';
 const list=async name=>local(name,{op:'list',assistant_id});
 const change=async(name,fields,status)=>local(name,{assistant_id,expectedVersion:(await list(name)).version,
    operationId:randomUUID(),...fields},status);
 const tool=(args,status)=>local('tools',args,status);
 const extensions=await list('extensions');
 assert.equal(extensions.items.length,0);
 assert.equal(extensions.builtins.length,3);
 async function register(id){
  const b=extensions.builtins.find(v=>v.id===id);
  const {manifest,digest,purpose}=b;
  const preview=await local('extensions',{assistant_id,op:'preview',manifest});
  assert.equal(digest,preview.digest);
  const staged=await change('extensions',{op:'stage',manifest});
  assert.equal(staged.item.enabled,false);
  const enabled=await change('extensions',{op:'enable',id});
  assert.equal(enabled.item.loaded,false);
  const scope={project,provider,source:manifest.kind,tool:id,operation:manifest.permissions[0],
     resource:manifest.tools[0],purpose,digest};
  const {item:grant}=await change('permissions',{op:'request',scope,expiresAt:Date.now()+600000});
  const approve=()=>change('permissions',{op:'approve',id:grant.id,scope});
  const revoke=()=>change('permissions',{op:'revoke',id:grant.id});
  return {approve,revoke,b,scope};
 }
 async function answer(project_id=project){
  const {id}=await post('new',{task:'计算 3 和 5',provider,project_id,role:'general',access:'write',
   files:[{file:'summary.md',data:Buffer.from('start-only line 7342\n').toString('base64')}]});
  const info=()=>post('detail',{id});
  await post('confirm',{id,revision:(await info()).revision});
  await until(async()=>{const d=await info();if(d.error)throw Error(d.error);return d.status==='answered'});
  const params=async ext=>{
   const d=await info(),f=d.files.find(v=>v.file==='summary.md');
   return {id:ext,job_id:id,expected_version:d.event,reply:d.reply,file:f.file,sha256:f.sha256};
  };
  return {id,info,params,history:()=>tool({op:'history',job_id:id})};
 }
 return {answer,list,change,register,tool,local,home,stop,state,server,post};
}
const inspect='relay.file-info',diff='relay.line-diff',hook='relay.delivery-note';

test('本机 MCP 只读检查，按操作取回原回执，重启后可核对且不改变验收',async t=>{
 const {answer,register,list,tool,home,stop,post,server}=await fixture(t);
 const {approve,revoke}=await register(inspect);
 const {id,params,info,history}=await answer();
 const choose=await params(inspect);
 const preview={op:'preview',...choose};
 await tool(preview,400);
 await approve();
 await tool({...preview,file:'not-selected.md'},400);
 await tool({...preview,sha256:'b'.repeat(64)},400);
 const p=await tool(preview);
 assert.equal(p.project,'sandbox-demo');
 const run={...choose,op:'run',operation_id:randomUUID(),proof:p.proof};
 await tool({...run,proof:'8'.repeat(64)},400);
 const results=await Promise.all([tool(run),tool(run),tool(run)]);
 const saved=results.find(r=>r.state==='complete');
 assert.ok(saved,JSON.stringify(results));
 assert.equal(saved.result.receipt.kind,'mcp');
 assert.equal(saved.result.value.sha256,choose.sha256);
 assert.equal(saved.result.value.format,'text');
 assert.ok(saved.result.value.lines>0);
 assert.ok(!JSON.stringify(saved).includes('start-only'));
 assert.equal((await list('extensions')).items[0].loaded,true);
 assert.equal((await info()).event,choose.expected_version+1);
 assert.equal((await info()).decision,undefined);
 assert.equal((await history()).items.length,1);
 assert.deepEqual(await tool(run),saved);
 await tool({...run,file:'different'},400);
 await revoke();
 assert.equal((await list('extensions')).items[0].loaded,false);
 await tool({...await params(inspect),op:'preview'},400);
 assert.deepEqual(await tool(run),saved);
 const call=await mcp(t,home,server);
 await call('worker_extensions',{op:'run',id:inspect},true);
 await post('close',{id,expected_version:(await info()).event});
 await until(async()=>!(await info()).live);
 await stop();
 const restart=await desk(t,home);
 const latest=await restart.post('action',{action:'local_tools',op:'receipt',job_id:id,operation_id:run.operation_id});
 assert.deepEqual(latest,saved);
 assert.deepEqual((await restart.post('action',{action:'local_tools',op:'history',job_id:id})).items,[saved]);
});

test('变更统计只比较任务初始副本，授权按项目绑定，版本和材料变化失效',async t=>{
 const {answer,register,change,local,tool,state}=await fixture(t);
 const {approve,b}=await register(diff);
 await approve();
 const job=await answer();
 const other=await answer('elsewhere');
 await tool({op:'preview',...await other.params(diff)},400);
 const selected=await job.params(diff);
 const preview={op:'preview',...selected};
 const p=await tool(preview);
 const run={...selected,op:'run',proof:p.proof,operation_id:randomUUID()};
 await change('extensions',{op:'disable',id:diff});
 await tool(run,400);
 await change('extensions',{op:'enable',id:diff});
 await tool(run,400);
 const good=await tool({...run,proof:(await tool(preview)).proof});
 assert.equal(good.state,'complete');
 assert.equal(good.result.receipt.kind,'plugin');
 assert.equal(good.result.value.removed,1);
 assert.ok(good.result.value.added>0);
 assert.equal(good.result.value.before_bytes,Buffer.byteLength('start-only line 7342\n'));
 assert.ok(!JSON.stringify(good).includes('start-only'));
 const second=await job.params(diff);
 const {proof}=await tool({...second,op:'preview'});
 const file=path.join(state,'jobs',job.id,'turns','1','files','summary.md');
 fs.writeFileSync(file,'changed');
 const failed=await tool({...second,op:'run',proof,operation_id:randomUUID()});
 assert.equal(failed.state,'failed');
 assert.ok(!failed.result.value);
 const history=await local('extensions',{id:diff,op:'history'});
 assert.deepEqual(history.history.map(h=>h.op),['enable','disable','enable','stage']);
 await change('extensions',{id:diff,op:'rollback',version:1,manifest:{...b.manifest,source:'other'}},400);
 assert.equal((await change('extensions',{id:diff,op:'rollback',version:1,manifest:b.manifest})).item.enabled,false);
});

test('回收提醒只处理有授权的项目标量，待批、撤权和停用时仍正常交付',async t=>{
 const {answer,register,change}=await fixture(t);
 const auth=await register(hook);
 assert.equal((await (await answer()).history()).hook,undefined);
 await auth.approve();
 const job=await answer();
 const report=(await job.history()).hook;
 assert.equal(report.ok,true);
 assert.equal(report.receipt.kind,'hook');
 assert.equal(report.value.files,1);
 assert.equal(report.value.test_exit_zero,false);
 assert.equal(report.value.review_tests,true);
 assert.ok(!JSON.stringify(report).includes('start-only'));
 assert.equal((await (await answer('elsewhere')).history()).hook,undefined);
 await auth.revoke();
 assert.equal((await (await answer()).history()).hook,undefined);
 await change('extensions',{op:'disable',id:hook});
 assert.equal((await (await answer()).history()).hook,undefined);
 assert.equal((await job.info()).status,'answered');
});
