import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const stamp=(expected_version=0)=>({expected_version,operation_id:randomUUID()});
const task='Create the first source file';
async function project(t){
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {localCollection,finishCollection} from './src/application/collection.ts';
  export {workspace} from './src/permissions/workspaces.ts';
  export {requestAutoStart,takeAutoStarts} from './src/permissions/auto-start.ts';
  export {syncAuthorizedProject} from './src/runtime/workspace-sync.ts';
  export {save} from './src/task-policy.ts';
 `);
 t.after(f.close);
 const root=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-folder-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
 const folder=path.join(root,'project'),bundle='workspace';
 fs.mkdirSync(folder);
 const a=f.api,{destination}=a.localWorkspace({op:'list'}).sites[0];
 const setup={op:'save',folder,bundle,provider:'demo',assistant_id:'default',access:'write',mode:'auto',destination};
 return {a,folder,bundle,setup};
}

test('工作台可以预览空目录、自动启动一次、回收首个文件，并复用原工作区',async t=>{
 const {a,folder,bundle,setup}=await project(t);
 const {empty_folder,count,identity,preview_sha256}=a.localWorkspace({op:'preview',folder,bundle});
 assert.equal(empty_folder,true);
 assert.equal(count,0);
 const request={...setup,identity,preview_sha256,task,...stamp()};
 const result=a.localWorkspace(request);
 assert.equal(result.auto_start_requested,true);
 assert.deepEqual(a.localWorkspace(request),result);
 const [r]=a.takeAutoStarts();
 assert.equal(r.id,result.job_id);
 assert.deepEqual(a.takeAutoStarts(),[]);
 const before=a.snapshot(r);
 assert.equal(before.size,0);
 a.localCollection({op:'set',bundle,mode:'merge',...stamp()});
 const after=new Map([['first.txt',Buffer.from('first')]]);
 r.reply=1;
 r.result={...a.save(r.id,before,after,r.job,[],1),answer:'ready'};
 r.status='answered';
 a.finishCollection(r,before);
 a.persist(r);
 assert.equal(fs.readFileSync(path.join(folder,'first.txt'),'utf8'),'first');
 const next=a.localWorkspace({op:'use',bundle,task,...stamp(1)});
 assert.equal(next.count,1);
});

test('worker_run 空目录重试、追加文件同步与撤权遵守既有操作号和目录授权',async t=>{
 const {a,folder,bundle}=await project(t);
 const request={folder,bundle,task,operation_id:randomUUID()};
 const first=a.prepareRun(request);
 assert.equal(first.project_configured,true);
 assert.equal(first.auto_start_requested,true);
 assert.equal(a.prepareRun(request).job_id,first.job_id);
 assert.deepEqual(a.takeAutoStarts().map(r=>r.id),[first.job_id]);
 assert.equal(a.prepareRun(request).auto_start_requested,false);
 assert.deepEqual(a.takeAutoStarts(),[]);
 const second=a.prepareRun({bundle,task});
 assert.equal(second.auto_start_requested,true);
 const r=a.read(first.job_id);
 fs.writeFileSync(path.join(folder,'first.txt'),'new host file');
 const sync=a.syncAuthorizedProject(r,randomUUID(),r.event);
 assert.equal(sync.added,1);
 assert.equal(a.snapshot(a.read(r.id)).get('first.txt').toString(),'new host file');
 a.localWorkspace({op:'revoke',bundle,...stamp(1)});
 assert.deepEqual(a.takeAutoStarts(),[]);
});

test('真空目录与全过滤目录分开处理，旧授权、只读和锁定清单不放宽',async t=>{
 const {a,folder,bundle,setup}=await project(t);
 const save=(overrides={})=>a.localWorkspace({...setup,...stamp(),...overrides});
 assert.throws(()=>save({lock_manifest:true}),/没有可导入/);
 assert.throws(()=>save({access:'read'}),/没有可导入/);
 assert.throws(()=>a.prepareRun({folder,bundle,task,selected_files:['missing.txt']}));
 const {identity,preview_sha256}=a.localWorkspace({op:'preview',folder});
 const file=path.join(folder,'private.txt');
 fs.writeFileSync(file,'test fixture');
 assert.throws(()=>save({identity,preview_sha256}),/预览不一致/);
 assert.ok(!a.localWorkspace({op:'preview',folder,ignore:'private.txt'}).empty_folder);
 assert.throws(()=>save({ignore:'private.txt'}),/没有可导入/);
 assert.throws(()=>a.prepareRun({folder,bundle,task,include:'*.ts'}),/没有可导入/);
 assert.equal(a.workspace(bundle),undefined);
 save();
 const regular=a.prepareRun({bundle,task});
 const [queued]=a.takeAutoStarts();
 assert.equal(queued.id,regular.job_id);
 assert.equal(a.requestAutoStart(queued,new Map()),false);
 fs.unlinkSync(file);
 assert.throws(()=>a.localWorkspace({op:'use',bundle,task,...stamp(1)}),/没有可导入/);
 assert.throws(()=>a.prepareRun({bundle,task}),/未找到可交付/);
 assert.deepEqual(a.takeAutoStarts(),[]);
});

for(const git of [false,true])test('只包含规则文件和空子目录的新项目能启动，忽略的内容不算空项目，git='+git,async t=>{
 const {a,folder,bundle,setup}=await project(t);
 if(git){
  execFileSync('git',['init','-q','--template=',folder],{windowsHide:true});
  assert.equal(a.localWorkspace({op:'preview',folder,bundle}).empty_folder,true);
 }
 fs.writeFileSync(path.join(folder,'.gitignore'),'hidden.txt\n');
 fs.mkdirSync(path.join(folder,'src','empty'),{recursive:true});
 const preview=()=>a.localWorkspace({op:'preview',folder,bundle});
 assert.equal(preview().empty_folder,true);
 const hidden=path.join(folder,'src','hidden.txt');
 fs.writeFileSync(hidden,'unavailable');
 assert.ok(!preview().empty_folder);
 assert.throws(()=>a.localWorkspace({...setup,task,...stamp()}),/没有可导入/);
 fs.unlinkSync(hidden);
 const saved=a.localWorkspace({...setup,task,...stamp()});
 assert.equal(saved.auto_start_requested,true);
 assert.equal(a.snapshot(a.read(saved.job_id)).size,0);
 assert.equal(a.prepareRun({bundle,task}).auto_start_requested,true);
});

test('空目录确认保留手动开始、身份校验和后续过滤限制',async t=>{
 const {a,folder,bundle,setup}=await project(t);
 const {identity}=a.localWorkspace({op:'preview',folder});
 const save=a.localWorkspace({...setup,identity,mode:'confirm',task,...stamp()});
 const r=a.read(save.job_id);
 assert.equal(save.auto_start_requested,false);
 assert.equal(a.requestAutoStart(r,a.snapshot(r)),false);
 fs.writeFileSync(path.join(folder,'.env'),'demo');
 assert.throws(()=>a.prepareRun({bundle,task}),/未找到可交付/);
 fs.renameSync(folder,folder+'-old');
 fs.mkdirSync(folder);
 assert.throws(()=>a.localWorkspace({op:'use',bundle,task,...stamp(1)}),/更换/);
 assert.throws(()=>a.prepareRun({bundle,task}),/更换/);
});
