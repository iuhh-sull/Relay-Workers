import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {build} from 'esbuild';

const bundle=await build({entryPoints:['frontend/components/transfer.ts'],write:false,bundle:true,format:'esm',platform:'browser'});
const {transferDialog}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const job_id=randomUUID(),next=randomUUID(),preview_id=randomUUID();
const d={job_id,provider:'alpha',event:9};
const info={job_id,version:d.event};
const source={id:'alpha',host:'alpha.invalid',model:'fixed',effort:'high'};
const target={...source,id:'beta',host:'beta.invalid',differences:['待核对模型目录']};
const text='已核对内容\n<img src=x>',file={file:'one.txt',bytes:Buffer.byteLength(text),status:'modified',
 sha256:createHash('sha256').update(text).digest('hex')};
const choices={...info,source,candidates:[target],materials:[file,{...file,file:'two.txt'}],
 history:[{job_id,provider:'alpha',usage:{used:34},answer:'<script>无效</script>',partial:true}]};
const preview={...info,preview_id,expires_at:Date.now()+360000,prompt:'原要求和本人手写进度',
 host:target.host,source_host:source.host,target:target.id,model:target.model,effort:target.effort,
 files:[{...file,text}],differences:target.differences};
const args={target:'beta',file_0:'yes',note:'手写进度'};
function setup(t,overrides={}){
 const calls=[],modals=[],opened=[],refreshes=[];
 const dialog=(title,html,caption,submit)=>modals.push({title,html,caption,submit});
 const open=()=>transferDialog(d,dialog,id=>opened.push(id),()=>refreshes.push(true));
 const submit=fields=>modals.at(-1).submit(fields);
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.equal(url,'./action');
  assert.equal(options.mode,'same-origin');
  const q=JSON.parse(options.body);
  assert.equal(q.job_id,job_id);assert.equal(q.action,'local_transfer');
  calls.push(q);
  if(overrides[q.op])return Response.json(await overrides[q.op](q));
  if(q.op==='list')return Response.json(choices);
  if(q.op==='preview')return Response.json(preview);
  assert.equal(q.preview_id,preview_id);
  assert.equal(q.expected_version,9);
  assert.equal(q.target,'beta');
  assert.ok(q.operation_id);
  const receipt={job_id,version:10,operation_id:q.operation_id,delivered:false};
  if(q.op==='reject')return Response.json({...receipt,status:'rejected'});
  assert.equal(q.op,'confirm');
  return Response.json({...receipt,status:'awaiting_confirmation',handoff:{id:next,provider:'beta'}});
 });
 return {open,submit,calls,modals,opened,refreshes};
}
test('接力对话框默认不选站点、文件或确认，HTML 转义且逐个校验文件',async t=>{
 const {open,submit,calls,modals,opened,refreshes}=setup(t);
 await open();
 assert.doesNotMatch(modals[0].html,/\bchecked\b|<script>/);
 assert.match(modals[0].html,/请选择目标站/);
 assert.match(modals[0].html,/已用 Token/);
 await assert.rejects(submit({target:''}));
 await submit(args);
 assert.deepEqual(calls[1].files,['one.txt']);
 assert.equal(calls[1].note,'手写进度');
 assert.doesNotMatch(modals[1].html,/\bchecked\b|<img |two.txt/);
 assert.match(modals[1].html,/&lt;img src=x&gt;/);
 assert.match(modals[1].html,/beta.invalid/);
 await assert.rejects(submit({decision:''}));
 assert.deepEqual(calls.map(q=>q.op),['list','preview']);
 await submit({decision:'confirm'});
 assert.deepEqual(calls.map(q=>q.op),['list','preview','confirm']);
 assert.deepEqual(opened,[next]);
 assert.deepEqual(refreshes,[true]);
});
test('拒绝或直接关闭时保留原任务，拒绝回执不会触发启动',async t=>{
 const {open,submit,calls,modals,opened}=setup(t);
 await open();
 assert.equal(calls.length,1);
 await submit(args);
 await submit({decision:'reject'});
 assert.match(modals[2].title,/留在原站/);
 assert.deepEqual(calls.map(q=>q.op),['list','preview','reject']);
 assert.deepEqual(opened,[]);
});
test('目标站、版本、文件数量、明文和 SHA-256 不一致时均停在选择页',async t=>{
 let override;
 const {open,submit,calls,modals,opened}=setup(t,{preview:()=>({...preview,...override})});
 await open();
 for(override of [{host:'other.invalid'},{source_host:'changed.invalid'},{model:'changed'},{effort:'low'},
   {version:10},{target:'third'},{job_id:next},{files:[]},{files:[{...file,text:'已核实内容\n<img src=x>'}]},
   {files:[{...file,sha256:'0'.repeat(64),text}]}])await assert.rejects(submit(args));
 assert.ok(calls.every(q=>['list','preview'].includes(q.op)));
 assert.equal(modals.length,1);assert.deepEqual(opened,[]);
});
test('过期不能确认，仍能拒绝',async t=>{
 const {open,submit,calls}=setup(t,{preview:()=>({...preview,expires_at:Date.now()-1})});
 await open();await submit(args);
 await assert.rejects(submit({decision:'confirm'}),/过期/);
 await submit({decision:'reject'});
 assert.deepEqual(calls.map(q=>q.op),['list','preview','reject']);
});
test('回执断开不自动重发，手动重试沿用同号且拒绝错误回执',async t=>{
 let count=0;
 const {open,submit,calls,opened}=setup(t,{confirm:q=>{
  if(++count===1)throw Error('断开');
  return {job_id,version:10,operation_id:q.operation_id,status:'awaiting_confirmation',delivered:false,
   handoff:{id:next,provider:count===2?'wrong':'beta'}};
 }});
 await open();await submit(args);
 await assert.rejects(submit({decision:'confirm'}),/断开/);
 assert.equal(calls.length,3);
 await assert.rejects(submit({decision:'reject'}));
 await assert.rejects(submit({decision:'confirm'}));
 assert.deepEqual(opened,[]);
 await submit({decision:'confirm'});
 assert.equal(new Set(calls.slice(2).map(q=>q.operation_id)).size,1);
 assert.deepEqual(opened,[next]);
});
test('已经接力时只读显示分站成果，允许查看后续会话',async t=>{
 const {open,submit,calls,modals,opened}=setup(t,{list:()=>({...choices,blocked:'已有接力记录',
  handoff:{id:next},history:[...choices.history,{job_id:next,provider:'beta',usage:{used:7},answer:'后续答复'}]})});
 await open();
 assert.match(modals[0].html,/后续答复/);
 assert.doesNotMatch(modals[0].html,/<input/);
 await submit({});
 assert.deepEqual(opened,[next]);
 assert.equal(calls.length,1);
});
