import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {cliRequest} from '../../src/interfaces/cli.ts';
import {testTemp} from '../temp.mjs';
import {plugin,browserAPI,until} from '../demo/helpers.mjs';
import {fixture} from '../qa/fixture.mjs';

test('主端命令行沿用 MCP 入口，支持追问、分段、增量等待和只查看变更',async()=>{
 const id=randomUUID(),ref={job_id:id};
 const request=(args,full=false)=>cliRequest(args,full);
 assert.deepEqual(await request(['run','读项目','--bundle','test','--preset','all_allow','--wait-ms','0']),
  {name:'worker_run',args:{task:'读项目',bundle:'test',preset:'all_allow',wait_ms:0}});
 assert.deepEqual(await request(['ask',id,'继续检查']),{name:'worker_continue',args:{...ref,message:'继续检查'}});
 assert.deepEqual(await request(['continue',id]),{name:'worker_continue',args:ref});
 for(const full of [false,true]){
  assert.deepEqual(await request(['run','继续工作','--bundle','test',full?'--retry':'--retry-mode','continuous'],full),
   {name:'worker_run',args:{task:'继续工作',bundle:'test',retry_mode:'continuous'}});
  assert.deepEqual(await request(['stop-retry',id],full),{name:'worker_control',args:{op:'stop_retry',...ref}});
 }
 assert.deepEqual(await request(['stop-retry','--job-id',id,'--operation-id','once','--expected-version','7']),
  {name:'worker_control',args:{op:'stop_retry',...ref,operation_id:'once',expected_version:7}});
 await assert.rejects(request(['run','test','--retry-mode','limited','--retry','off']));
 assert.deepEqual(await request(['wait',id,'--seconds','1','--after-event','27']),
  {name:'worker_wait',args:{...ref,seconds:1,after_event:27}});
 assert.deepEqual(await request(['events',id,'--after-event','3']),
  {name:'worker_inspect',args:{view:'events',...ref,after_event:3}});
 const page=['result',id,'--limit','42','--offset','1','--source','previous','--reply','2'];
 const args={...ref,limit:42,offset:1,source:'previous',reply:2};
 assert.deepEqual(await request(page),{name:'worker_inspect',args:{view:'result',...args}});
 assert.deepEqual(await request(page,true),{name:'worker_result',args});
 assert.deepEqual(await request(['diagnostics',id],true),{name:'worker_diagnostics',args:ref});
 assert.deepEqual(await request(['collect',id]),{name:'worker_collect',args:{...ref,op:'inspect'}});
 assert.deepEqual(await request(['collect',id,'--apply']),{name:'worker_collect',args:{...ref,op:'collect'}});
 await assert.rejects(request(['run','test','--folder','one','--folder','two']));
 await assert.rejects(request(['ask',id]));
 await assert.rejects(request(['call']));
});

test('独立 CLI 从解压包启动，无参数不等待 stdin，命令退出后原任务和独立后台仍可用',{timeout:30000},async t=>{
 const dir=testTemp('CLI 空格-'),entry=path.join(dir,'relay.mjs');
 const state=path.join(dir,'CodexWorkersV2'),marker=path.join(state,'desk.json');
 const env={PATH:process.env.PATH,HOME:dir,USERPROFILE:dir,LOCALAPPDATA:dir,TMPDIR:dir};
 if(process.platform==='win32')Object.assign(env,{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR});
 t.after(async()=>{
  try{
   if(fs.existsSync(marker)){
    const {port,instance,pid}=JSON.parse(fs.readFileSync(marker,'utf8'));
    const {post}=await browserAPI('http://127.0.0.1:'+port+'/w/'+instance+'/');
    await post('shutdown');
    // On Windows the desk can still hold files after removing its marker.
    assert.ok(Number.isSafeInteger(pid)&&pid>0&&pid!==process.pid);
    await until(()=>{
     if(fs.existsSync(marker))return false;
     if(process.platform!=='win32')return true;
     try{process.kill(pid,0);return false}
     catch(error){if(error.code==='ESRCH')return true;throw error}
    });
   }
  }finally{await fs.promises.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
 });
 fs.mkdirSync(path.join(dir,'plugins'));
 fs.symlinkSync(plugin,path.join(dir,'plugins/relay-workers'),'junction');
 fs.copyFileSync('release/windows/relay.mjs',entry);
 fs.mkdirSync(state);
 fs.writeFileSync(path.join(state,'profiles.json'),JSON.stringify({
  providers:{offline:{baseURL:'https://offline.example.invalid/v1',secret:'OFFLINE_TEST_SLOT',model:'sim',backend:'codex'}},
  roles:{general:'offline'}
 }));
 const child=spawn(process.execPath,[entry],{env,timeout:5000,stdio:['pipe','pipe','pipe']});
 let output='';
 child.stdout.on('data',b=>output+=b);
 assert.deepEqual(await once(child,'close'),[0,null]);
 assert.ok(JSON.parse(output).commands.length);
 const invoke=(args,{code=0,input,full=false}={})=>{
  const command=full?[path.join(plugin,'server.mjs'),'cli']:[entry];
  const params=full?{...env,RELAY_MCP_PROFILE:'full'}:env;
  const result=spawnSync(process.execPath,[...command,...args],{env:params,timeout:12000,encoding:'utf8',input});
  assert.ifError(result.error);
  assert.doesNotMatch(result.stdout+result.stderr,/OFFLINE_TEST_SLOT|private-test-value/);
  const body=JSON.parse(result.stdout);
  assert.equal(result.status,code,body.code??'exit');
  return body;
 };
 assert.deepEqual(invoke(['list']).providers.map(p=>p.id),['offline']);
 invoke(['call','--stdin'],{input:'{"private-test-value":',code:2});
 const rejected=invoke(['call','worker_wait','--stdin'],{input:'{"job_id":"private-test-value"}',code:1});
 assert.equal(rejected.code,'INVALID_ARGUMENTS');
 assert.equal(fs.existsSync(marker),false);
 // A text draft needs confirmation. Neither CLI command contacts a model.
 const draft=invoke(['run','离线草稿','--provider','offline','--classification','public','--retry-mode','continuous','--wait-ms','0']);
 assert.equal(draft.status,'awaiting_confirmation');
 const owner=JSON.parse(fs.readFileSync(marker,'utf8')).pid;
 const status=invoke(['status',draft.job_id],{full:true});
 assert.equal(status.job_id,draft.job_id);
 assert.equal(status.config_snapshot.continuity.retry_mode,'continuous');
 const input=JSON.stringify({name:'worker_inspect',arguments:{view:'events',job_id:draft.job_id}});
 assert.equal(invoke(['call','--stdin'],{input}).last_event,draft.event);
 const change=invoke(['retry-mode',draft.job_id,'limited','--retry-limit','8']);
 assert.equal(change.state,'saved');
 const updated=invoke(['status',draft.job_id]).config_snapshot.continuity;
 assert.equal(updated.retry_mode,'limited');
 assert.equal(updated.retry_limit,8);
 assert.equal(invoke(['retry-mode',draft.job_id,'off'],{full:true}).state,'saved');
 assert.equal(invoke(['stop-retry',draft.job_id]).requested,false);
 assert.equal(JSON.parse(fs.readFileSync(marker,'utf8')).pid,owner);
});

test('worker_run 的重试模式只覆盖本次任务，新目录、已有工作区、继承和纯文本均可设置',async t=>{
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {save} from './src/task-policy.ts';
  export {finishCollection} from './src/application/collection.ts';
 `);
 t.after(f.close);
 const {api}=f,task='Retry configuration check';
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'retry-project-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 fs.writeFileSync(path.join(folder,'test.py'),'print("hello")');
 fs.mkdirSync(api.state,{recursive:true});
 fs.writeFileSync(path.join(api.state,'scheduler.json'),JSON.stringify({sites:{demo:{continuity:{retry_mode:'off'}}}}));
 const start=(fields,retry_mode)=>{
  const r=api.read(api.prepareRun({task,...fields,...(retry_mode?{retry_mode}:{})}).job_id);
  assert.equal(r.job.continuity?.retry_mode,retry_mode);
  assert.equal(r.context.configSnapshot.continuity.retry_mode,retry_mode??'off');
  return r;
 };
 const operation_id=randomUUID();
 const first=start({folder,operation_id},'continuous');
 const bundle=first.job.bundle;
 assert.throws(()=>api.prepareRun({task,folder,operation_id,retry_mode:'off'}),/不一致/);
 start({bundle},'limited');
 start({bundle});
 start({provider:'demo',classification:'public'},'continuous');
 const before=api.snapshot(first),after=new Map(before);
 after.set('test.py',Buffer.from('print("updated")'));
 first.reply=1;
 first.status='answered';
 first.result={...api.save(first.id,before,after,first.job,[],1),answer:'ready'};
 api.finishCollection(first,before);
 api.persist(first);
 const child=start({inherit_from:first.id},'off');
 assert.equal(child.context.inheritance.source_id,first.id);
 assert.equal(api.read(first.id).job.continuity.retry_mode,'continuous');
 assert.throws(()=>api.prepareRun({task,bundle,retry_mode:'invalid'}));
});
