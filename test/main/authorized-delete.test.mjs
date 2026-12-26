import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const stamp=(expected_version=0)=>({expected_version,operation_id:randomUUID()});
async function setup(t,{protect=false}={}){
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts';
  export {localCollection,finishCollection} from './src/application/collection.ts';
  export {recentMerge} from './src/application/merge-undo.ts';
  export {takeAutoStarts} from './src/permissions/auto-start.ts';
  export {save} from './src/task-policy.ts';
 `);
 t.after(f.close);
 const a=f.api,folder=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-delete-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:5}));
 const bundle='workspace',file='old.ts',target=path.join(folder,file);
 const source=protect?'const apiKey = "demo-'+randomUUID().slice(0,16)+'";':'old content';
 fs.writeFileSync(target,source);
 fs.writeFileSync(path.join(folder,'keep.ts'),'stay');
 const {destination}=a.localWorkspace({op:'list'}).sites[0];
 const q={op:'save',folder,bundle,provider:'demo',assistant_id:'default',access:'write',mode:'auto',destination,task:'Remove obsolete file',...stamp()};
 const initial=a.localWorkspace(q);
 if(protect){
  const {proof,expires}=initial.copy_review;
  a.localWorkspace({...q,copy_choice:{proof,expires,include:[],protect:[0]}});
 }
 const [r]=a.takeAutoStarts();
 const setting=(fields={})=>a.localCollection({op:'set',bundle,mode:'merge',...stamp(),...fields});
 const enable=()=>setting({workspace_version:1,delete_files:true});
 const collect=()=>a.localCollection({op:'collect',job_id:r.id,operation_id:randomUUID()});
 const undo=()=>a.localCollection({op:'undo',job_id:r.id,batch:a.recentMerge(r.id).batch,confirmed:true,operation_id:randomUUID()});
 const answer=(excluded=false)=>{
  const before=a.snapshot(r),after=new Map(before);
  after.delete(file);
  if(excluded)after.excluded={limits:1};
  r.reply=(r.reply??0)+1;
  r.result={...a.save(r.id,before,after,r.job,[],r.reply),answer:'ready'};
  r.status='answered';
  a.finishCollection(r,before);
  a.persist(r);
  return r.result.collection;
 };
 const content=()=>fs.readFileSync(target,'utf8');
 return {a,r,setting,enable,answer,source,content,target,undo,collect};
}

test('existing merge grants do not delete, and a stale or missing grant cannot opt in',async t=>{
 const {setting,answer,source,content}=await setup(t);
 assert.throws(()=>setting({delete_files:true}));
 assert.throws(()=>setting({workspace_version:2,delete_files:true}));
 assert.throws(()=>setting({workspace_version:1,mode:'review',delete_files:true}));
 setting();
 assert.equal(answer().pending,1);
 assert.equal(content(),source);
});

test('explicit deletion can be reversed once and recollecting does not replay it',async t=>{
 const {enable,answer,source,content,target,undo,collect}=await setup(t);
 assert.equal(enable().delete_files,true);
 assert.equal(answer().merged,1);
 assert.equal(fs.existsSync(target),false);
 undo();
 assert.equal(content(),source);
 assert.equal(collect().undone,1);
 assert.equal(content(),source);
});

test('host edits before deletion and new files before undo always win',async t=>{
 const {enable,answer,source,content,target,undo}=await setup(t);
 enable();
 fs.writeFileSync(target,'IDE');
 assert.equal(answer().conflicts,1);
 assert.equal(content(),'IDE');
 fs.writeFileSync(target,source);
 assert.equal(answer().merged,1);
 fs.writeFileSync(target,'new user file');
 undo();
 assert.equal(content(),'new user file');
});

test('incomplete exports and masked originals are not automatically deleted',async t=>{
 const {enable,answer,source,content}=await setup(t,{protect:true});
 enable();
 assert.equal(answer(true).merged,0);
 assert.equal(content(),source);
 assert.equal(answer().conflicts,1);
 assert.equal(content(),source);
});
