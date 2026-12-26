import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const stamp=(expected_version=0)=>({expected_version,operation_id:randomUUID()});
async function project(t){
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {localCollection,finishCollection} from './src/application/collection.ts';
  export {takeAutoStarts} from './src/permissions/auto-start.ts';
  export {save} from './src/task-policy.ts';
 `);
 t.after(f.close);
 const folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-writeback-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}));
 const a=f.api,bundle='workspace',task='Create the first file';
 const {destination}=a.localWorkspace({op:'list'}).sites[0];
 const setup={op:'save',folder,bundle,provider:'demo',assistant_id:'default',access:'write',mode:'auto',destination};
 const policy=()=>a.localCollection({op:'get',bundle});
 return {a,folder,bundle,task,setup,policy};
}

test('在本机导入空目录时选答复后写回，首个任务直接生效且重试不会重复授权',async t=>{
 const {a,folder,task,setup,policy}=await project(t);
 const {identity,preview_sha256}=a.localWorkspace({op:'preview',folder});
 const request={...setup,identity,preview_sha256,task,writeback:{when:'answer'},...stamp()};
 const result=a.localWorkspace(request);
 assert.equal(result.auto_start_requested,true);
 assert.deepEqual(a.localWorkspace(request),result);
 assert.equal(policy().mode,'merge');
 assert.equal(policy().version,1);
 assert.ok(!policy().delete_files&&!policy().after_command);
 const [r]=a.takeAutoStarts();
 assert.equal(r.id,result.job_id);
 const before=a.snapshot(r),after=new Map([['first.txt',Buffer.from('first')]]);
 r.reply=1;
 r.result={...a.save(r.id,before,after,r.job,[],1),answer:'ready'};
 r.status='answered';
 a.finishCollection(r,before);
 a.persist(r);
 assert.equal(fs.readFileSync(path.join(folder,'first.txt'),'utf8'),'first');
});

test('只读、固定清单、暂停自动开始或旧策略不能授权提前写回，失败不留下任务或工作区',async t=>{
 const {a,folder,task,setup,policy}=await project(t);
 fs.writeFileSync(path.join(folder,'seed.txt'),'seed');
 const early={when:'command'};
 for(const patch of [{access:'read'},{file_scope:['seed.txt']},{lock_manifest:true},{mode:'confirm'}]){
  assert.throws(()=>a.localWorkspace({...setup,...patch,task,writeback:early,...stamp()}),/写回|回收/);
 }
 assert.throws(()=>a.localWorkspace({...setup,writeback:{...early,delete_files:true},...stamp()}));
 assert.deepEqual(a.takeAutoStarts(),[]);
 assert.deepEqual(a.localWorkspace({op:'list'}).items,[]);
 a.localWorkspace({...setup,...stamp()});
 assert.equal(policy().mode,'review');
 assert.throws(()=>a.localWorkspace({...setup,...stamp(1),writeback:early}),/回收设置/);
 assert.throws(()=>a.localWorkspace({...setup,...stamp(1),writeback:{...early,expected_version:10}}),/回收设置/);
 assert.equal(policy().workspace_version,1);
 assert.equal(policy().mode,'review');
});

test('改算力、追加排除保留原写回策略，删除需重授，旧窗口不得恢复写回',async t=>{
 const {a,bundle,setup,policy}=await project(t);
 a.localWorkspace({...setup,...stamp(),writeback:{when:'command'}});
 a.localCollection({op:'set',bundle,mode:'merge',after_command:true,delete_files:true,delete_after_command:true,
  workspace_version:1,...stamp(policy().version)});
 const compute={memory_gib:8,cpu_percent:400};
 const resize={...setup,compute,...stamp(1),writeback:{expected_version:policy().version}};
 const saved=a.localWorkspace(resize);
 assert.deepEqual(saved.writeback_paused,['delete']);
 assert.deepEqual(a.localWorkspace(resize),JSON.parse(JSON.stringify(saved)));
 assert.equal(policy().after_command,true);
 assert.equal(policy().workspace_version,2);
 assert.ok(!policy().delete_files&&!policy().delete_after_command);
 const reduced={...setup,compute,...stamp(2),ignore:'private/\ncache/'};
 assert.equal(a.localWorkspace(reduced).writeback_paused,undefined);
 assert.equal(policy().after_command,true);
 const stale={...reduced,...stamp(3),writeback:{expected_version:policy().version}};
 a.localCollection({op:'set',bundle,mode:'review',workspace_version:3,...stamp(policy().version)});
 assert.throws(()=>a.localWorkspace(stale),/回收设置/);
 assert.equal(policy().mode,'review');
 assert.equal(policy().workspace_version,3);
});

test('原答复后写回可续用，明确改为只保存任务库优先',async t=>{
 const {a,setup,policy}=await project(t);
 a.localWorkspace({...setup,...stamp(),writeback:{when:'answer'}});
 a.localWorkspace({...setup,...stamp(1),ignore:'private/'});
 assert.equal(policy().mode,'merge');
 assert.ok(!policy().after_command);
 a.localWorkspace({...setup,...stamp(2),ignore:'private/',writeback:{when:'review',expected_version:policy().version}});
 assert.equal(policy().mode,'review');
});

test('扩权、放开排除、锁定、切只读或确认模式均不续用命令后写回',async t=>{
 const {a,folder,setup,policy}=await project(t);
 fs.writeFileSync(path.join(folder,'app.txt'),'ok');
 let version=0;
 const base={...setup,ignore:'private/\n*.log',file_scope:null,lock_manifest:false,public_search:false,compute:{},trust_instructions:false};
 for(const change of [{access:'exec'},{public_search:true},{trust_instructions:true},{mode:'confirm'},
  {access:'read'},{lock_manifest:true},{ignore:'private/'},{ignore:base.ignore+'\n!visible.log'},
  {capacity:{files:600,file_mib:32,total_mib:64}},{compute:{agents:{max_threads:2}}}]){
  const expected_version=version?policy().version:undefined;
  a.localWorkspace({...base,...stamp(version++),writeback:{when:'command',expected_version}});
  assert.equal(policy().after_command,true);
  const saved=a.localWorkspace({...base,...change,...stamp(version++),writeback:{expected_version:policy().version}});
  assert.deepEqual(saved.writeback_paused,['answer','command'],JSON.stringify(change));
  assert.equal(policy().mode,'review');
  assert.ok(!policy().after_command);
 }
});

test('忽略规则首行 BOM 移到中间或磁盘规则变化均需重新确认',async t=>{
 const {a,folder,setup,policy}=await project(t);
 fs.writeFileSync(path.join(folder,'main.txt'),'local');
 fs.mkdirSync(path.join(folder,'private'));
 fs.writeFileSync(path.join(folder,'private','hidden.txt'),'held back');
 const initial={...setup,ignore:'\ufeffprivate/'};
 const first=a.localWorkspace({...initial,...stamp(),writeback:{when:'command'}});
 assert.equal(first.count,1);
 const moved=a.localWorkspace({...setup,...stamp(1),ignore:'extra/\n'+initial.ignore});
 assert.equal(moved.count,2);
 assert.deepEqual(moved.writeback_paused,['answer','command']);
 a.localWorkspace({...initial,...stamp(2),writeback:{when:'command',expected_version:policy().version}});
 fs.writeFileSync(path.join(folder,'.gitignore'),'*.log');
 const changed=a.localWorkspace({...initial,...stamp(3)});
 assert.deepEqual(changed.writeback_paused,['answer','command']);
 assert.equal(policy().mode,'review');
});

test('自定义软件源恢复为更宽的默认列表时不续用写回权限',async t=>{
 const {a,setup,policy}=await project(t);
 const compute={packages:true,workspace_cli:true};
 const options={...setup,access:'exec'};
 a.localWorkspace({...options,...stamp(),compute:{...compute,package_hosts:['pypi.org']},writeback:{when:'command'}});
 const saved=a.localWorkspace({...options,...stamp(1),compute});
 assert.deepEqual(saved.writeback_paused,['answer','command']);
 assert.equal(policy().mode,'review');
});

test('调用方不能经 worker_run 或项目建议写回本机，自动建项默认只保存到任务库',async t=>{
 const {a,bundle,folder,task,setup,policy}=await project(t);
 const writeback={when:'answer'};
 assert.throws(()=>a.prepareRun({folder,bundle,task,writeback}));
 assert.throws(()=>a.localWorkspace({...setup,...stamp(),task,writeback},
  {domain:'intent:run',operation_id:randomUUID(),payload:{}}),/本机/);
 assert.equal(a.prepareRun({folder,bundle,task}).project_configured,true);
 assert.equal(policy().mode,'review');
 assert.equal(policy().version,0);
});
