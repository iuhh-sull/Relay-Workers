import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root=path.resolve(import.meta.dirname,'../..');
const cli='test/main/schema.mjs',schema='src/config/codex-0.177.4.json';
const installer='release/runtime/sandbox/install-cli.py';
const source=()=>JSON.parse(fs.readFileSync(path.join(root,schema)));

function isolated(t){
 const dir=fs.mkdtempSync(path.join(import.meta.dirname,'schema-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 // A malformed live profile must never stop a build-time schema check.
 fs.mkdirSync(path.join(dir,'CodexWorkersV2'));
 fs.writeFileSync(path.join(dir,'CodexWorkersV2/profiles.json'),'not json');
 const run=(code,args=[],base=root)=>{
  const proc=spawnSync(process.execPath,[path.join(base,cli),...args],{
   cwd:dir,encoding:'utf8',timeout:20000,
   env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,LOCALAPPDATA:dir,
    HOME:dir,USERPROFILE:dir,TMPDIR:dir,TMP:dir,TEMP:dir}});
  assert.equal(proc.status,code,proc.error?.message||proc.stderr+'\n'+proc.stdout);
  return JSON.parse(code===2?proc.stderr:proc.stdout);
 };
 const compare=(candidate,code=1)=>{
  const file=path.join(dir,'候选 规范.json');
  const input=JSON.stringify(candidate);
  fs.writeFileSync(file,input);
  const report=run(code,[file]);
  assert.equal(fs.readFileSync(file,'utf8'),input);
  return report;
 };
 return {run,compare,dir};
}

test('固定版本、中文兼容表和运行目录一致，不依赖用户配置或构建产物',t=>{
 const {run,compare}=isolated(t);
 const result=run(0);
 assert.equal(result.ok,true);
 assert.equal(result.count,106);
 assert.equal(result.base,result.installerVersion);
 assert.equal(result.definitions,Object.keys(source().definitions).length);
 const same=compare(source(),0);
 assert.equal(same.ok,true);
 assert.deepEqual(same.candidate.changed,[]);
 assert.notEqual(same.candidate.sha256,result.sha256,'换排版不应算作规范差异');
});

test('直接变更、删除、新增、间接和共享引用变化都出现在 JSON 报告里',t=>{
 const {compare}=isolated(t);
 const next=source();
 next.properties.model.minLength=2;
 next.properties.new_option={type:'boolean'};
 delete next.properties.windows;
 next.definitions.AgentRoleToml.properties.description.minLength=1;
 next.definitions.ReasoningEffort.minLength=3;
 next.additionalProperties=true;
 const {candidate,ok}=compare(next);
 assert.equal(ok,false);
 assert.deepEqual(candidate.added,['new_option']);
 assert.deepEqual(candidate.removed,['windows']);
 for(const key of ['model','agents','profiles','model_reasoning_effort','plan_mode_reasoning_effort'])
  assert.ok(candidate.changed.includes(key),key);
 assert.deepEqual(candidate.definitions.changed,['AgentRoleToml','ReasoningEffort']);
 assert.deepEqual(candidate.root.changed,['additionalProperties']);
});

test('引用循环能终止，缺失定义与外部引用均不会被静默接受',t=>{
 const {compare}=isolated(t);
 const next=source();
 next.definitions.AgentRoleToml.properties.recursive={$ref:'#/definitions/AgentsToml'};
 delete next.definitions.ReasoningEffort;
 next.properties.unknown={$ref:'https://example.invalid/unused.json'};
 const {candidate}=compare(next);
 assert.ok(candidate.changed.includes('agents'));
 assert.deepEqual(candidate.definitions.removed,['ReasoningEffort']);
 assert.deepEqual(candidate.missingReferences,['#/definitions/ReasoningEffort']);
 assert.equal(candidate.unsupportedReferences,1);
 assert.ok(!JSON.stringify(candidate).includes('example.invalid'));
});

test('格式错误的本地文件或网址返回错误，不回显文件内容',t=>{
 const {run,compare,dir}=isolated(t);
 assert.equal(compare({properties:[]},2).ok,false);
 fs.writeFileSync(path.join(dir,'bad.json'),'broken candidate content');
 assert.ok(!run(2,['bad.json']).error.includes('broken candidate content'));
 assert.equal(run(2,['https://example.invalid/never.json']).ok,false);
});

test('镜像固定版本变化后自动比较同目录新规范，也能定位兼容表偏差',t=>{
 const {run,dir}=isolated(t);
 for(const relative of [cli,installer,'src/config','src/core/errors.ts','src/privacy.ts','src/permissions/material.ts','shared/copy-path.ts']){
  const dest=path.join(dir,relative);
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.cpSync(path.join(root,relative),dest,{recursive:true});
 }
 const next=source();
 next.definitions.AgentRoleToml.properties.description.minLength=2;
 fs.writeFileSync(path.join(dir,'src/config/codex-0.179.2.json'),JSON.stringify(next));
 fs.writeFileSync(path.join(dir,installer),"VERSION = '0.179.2'\n");
 const table=path.join(dir,'src/config/COMPATIBILITY.md');
 fs.writeFileSync(table,fs.readFileSync(table,'utf8').replace('| agents |','| unknown |'));
 const report=run(1,[],dir);
 assert.equal(report.installerVersion,'0.179.2');
 assert.deepEqual(report.candidate.changed,['agents']);
 assert.ok(report.problems.some(line=>line.includes('agents')));
});
