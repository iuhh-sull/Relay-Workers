import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const root=fs.mkdtempSync(path.join(import.meta.dirname,'retention-'));
const previous=process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA=root;
let api;
after(()=>{
 api?.closeStorage();
 if(previous===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=previous;
 fs.rmSync(root,{recursive:true,force:true});
});
fs.writeFileSync(path.join(root,'profiles.json'),JSON.stringify({
 providers:{demo:{baseURL:'https://example.invalid/v1',secret:'WORKER_DEMO_KEY',model:'mock',backend:'codex'}},roles:{general:'mock'}
}));
const fixture=path.join(root,'app.mjs');
await build({stdin:{contents:`
 export {memoryAction,localMemoryAction} from './src/memory/index.js';
 export {localRetentionAction} from './src/memory/retention.js';
 export {state,jobInput} from './src/policy.js';
 export {store,closeStorage} from './src/storage/database.js';
 export {create,persist,factsSince,read,checkpointJob,readCheckpoint} from './src/state.js';
`,resolveDir:process.cwd()},bundle:true,platform:'node',format:'esm',packages:'external',outfile:fixture});
api=await import(pathToFileURL(fixture).href);
assert.equal(path.dirname(api.state),root);
const {memoryAction:mem,localRetentionAction:ret,localMemoryAction:local}=api;
const task=()=>api.create(randomUUID(),api.jobInput.parse({task:'模拟',classification:'public',approved_providers:['demo']}),'demo',new Map());
const sample='本地测试甲乙丙己庚辛';
const add=p=>mem({op:'add',text:sample,...p});
const commit=p=>({op:'confirm',...p.filter,confirm:true,operation_id:randomUUID(),token:p.token});

test('本地筛选范围、保护、修改冲突、确认回滚与幂等重试',()=>{
 const r=task(),saved=api.checkpointJob(r.id);
 const f={assistant_id:'甲',project_id:'A',mode:'history'};
 const a=add(f),b=add(f);
 add({...f,pinned:true});add({...f,job_id:r.id});add({...f,project_id:'B'});
 assert.throws(()=>ret({op:'preview'}),/范围/);
 const p=ret({op:'preview',...f});
 assert.equal(p.count,2);assert.equal(p.protected_count,2);
 assert.equal(JSON.stringify(p).includes(sample),false);
 assert.throws(()=>ret({...commit(p),project_id:'B'}),/变化/);
 assert.throws(()=>ret({...commit(p),confirm:false}));
 mem({...f,op:'update',id:a.id,text:sample+'2'});
 assert.throws(()=>ret(commit(p)),/变化/);
 const current=ret({op:'preview',...f});
 const cmd=commit(current),db=api.store().db;
 db.exec("CREATE TRIGGER deny BEFORE DELETE ON memories BEGIN SELECT RAISE(ABORT,'fault'); END");
 try{assert.throws(()=>ret(cmd),/fault/)}finally{db.exec('DROP TRIGGER deny')}
 assert.equal(mem({...f,op:'get',id:b.id}).text,sample);
 const ack=ret(cmd);
 assert.equal(ack.deleted,2);assert.deepEqual(ret(cmd),ack);
 assert.equal(db.prepare('SELECT count(*) n FROM terms WHERE id IN (?,?)').get(a.id,b.id).n,0);
 assert.equal(mem({op:'list',...f}).items.length,1);
 assert.equal(api.readCheckpoint(r.id,saved.id).record.id,r.id);
 assert.equal(api.read(r.id).status,'awaiting_confirmation');
});
test('未指定 mode 仅清理过期，时间边界、过期令牌和上限提示',t=>{
 const filter={project_id:'C'};
 const record=add({...filter,expires_at:0});add(filter);
 assert.equal(ret({op:'preview',...filter,until:record.updated_at-1}).count,0);
 const p=ret({op:'preview',since:record.updated_at,until:record.updated_at});
 assert.equal(p.count,1);
 const now=t.mock.method(Date,'now',()=>p.expires_at);
 try{assert.throws(()=>ret(commit(p)),/过期/)}finally{now.mock.restore()}
 assert.equal(ret(commit(p)).deleted,1);
 assert.equal(ret({op:'usage',limit_bytes:1}).warning,'limit');
 assert.equal(ret({op:'usage'}).fts5,true);
});
test('同一任务的事实验证、六层优先级、分层隔离、撤回确认和内存 FTS5',()=>{
 const r=task(),scope={job_id:r.id};
 api.persist(r,undefined,[{kind:'execution',data:{state:'finished',execution_id:'local',code:1}}]);
 const fact_id=api.factsSince(r.id,0,'execution')[0].id;
 const verify=(m,basis,extra={})=>local({op:'verify',...scope,id:m.id,basis,expected_version:m.version,
  operation_id:randomUUID(),confirm:true,...extra});
 const evidence=add({...scope,topic:'路线'});
 assert.throws(()=>verify(evidence,'fact',{fact_id:randomUUID()}),/证据/);
 verify(evidence,'fact',{fact_id});
 const decision=add(scope),instruction=add({...scope,topic:'路线'}),summary=add(scope);
 verify(decision,'decision');verify(instruction,'instruction');verify(summary,'summary');
 const pinned=add({assistant_id:'甲组',pinned:true});const other=add({project_id:'本项目',basis:'instruction',confidence:'confirmed'});
 add({assistant_id:'其他助手',project_id:'本项目'});
 add({...scope,disabled:true});
 const q={op:'retrieve',...scope,assistant_id:'甲组',project_id:'本项目',query:'甲乙丙  本地'};
 const hits=local(q);
 assert.equal(hits.engine,'fts5');
 assert.deepEqual(hits.items.map(x=>x.priority),[1,2,3,4,5,6]);
 assert.deepEqual(hits.items.map(x=>x.id),[instruction,pinned,evidence,decision,summary,other].map(x=>x.id));
 assert.deepEqual(hits.conflicts,[{topic:'路线',winner:instruction.id,alternatives:[evidence.id]}]);
 assert.deepEqual(local({...q,offset:2,limit:1}).conflicts,hits.conflicts);
 assert.equal(local({...q,query:'本地'}).total,6);
 assert.equal(local({...q,query:'" OR 1'}).total,0);
 assert.throws(()=>mem({...scope,op:'verify'}));
 mem({...scope,op:'update',id:evidence.id,text:'新的内容'});
 assert.equal(mem({...scope,op:'get',id:evidence.id}).confidence,'unverified');
 for(const name of fs.readdirSync(api.state)){
  const file=path.join(api.state,name);
  if(fs.statSync(file).isFile())assert.equal(fs.readFileSync(file).includes(Buffer.from(sample)),false);
 }
});
