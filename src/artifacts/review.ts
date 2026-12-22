import {type Content,contentHash,equalContent} from '../permissions/file-content.js';
import {addWarning} from '../permissions/copy-report.js';
import {projectAccess} from '../permissions/active.js';
import {checkStoredContent} from '../permissions/bundle.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {stripVTControlCharacters} from 'node:util';
import {z} from 'zod';
import {createTwoFilesPatch} from 'diff';
import {checkText,clean,fail,inputs,safeName,textFile,type Files} from '../policy.js';
import {answerInputLayers,dir,snapshot,type RecordJob} from '../state.js';
import {syncedSince} from '../runtime/workspace-sync-state.js';
import {decisionFor} from './outcome.js';
import {changesArchive} from './archive.js';

export const sha256=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
const artifact=z.object({
 file:z.string(),status:z.enum(['added','modified','deleted']),
 bytes:z.int().min(0).max(33554432),sha256:z.string()
});
const manifest=z.object({artifacts:z.array(artifact).max(1000),skipped:z.int().nonnegative(),
 excluded:z.object({restricted:z.int().nonnegative(),limits:z.int().nonnegative(),unreadable:z.int().nonnegative()}).optional()});
function checkedManifest(raw:Buffer,r:RecordJob){
 const m=manifest.parse(JSON.parse(raw.toString()));
 if(m.excluded&&(['restricted','limits','unreadable'] as const)
    .some(k=>m.excluded![k]!==r.result.excluded?.[k]))
  fail('成果清单的遗漏记录与任务不符');
 return m;
}
const digest=(buf?:Content)=>buf===undefined?null:contentHash(buf);
const key=(file:string)=>safeName(file).normalize('NFC').toLowerCase();

function load(file:string,max:number){
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.nlink!==1||st.size>max||fs.realpathSync.native(file)!==path.resolve(file))
  fail('成果文件路径、类型或大小异常');
 const bytes=fs.readFileSync(file);
 if(bytes.length!==st.size)fail('读取期间成果有变化');
 return bytes;
}
export function artifactFolder(r:RecordJob){
 const turn=r.result?.storageTurn??((r.reply??0)+(r.result?.partial?1:0));
 if(!Number.isSafeInteger(turn)||turn<0)fail('成果位置无效');
 return path.join(dir(r.id),...(turn?['turns',String(turn)]:[]));
}
const folder=artifactFolder;

export function sealedArtifacts(r:RecordJob){
 if(!r.result?.manifest_sha256)fail('没有可核对的回收清单');
 const raw=load(path.join(folder(r),'manifest.json'),1024*1024);
 if(sha256(raw)!==r.result.manifest_sha256)fail('回收清单校验未通过');
 const items=checkedManifest(raw,r).artifacts;
 if(items.length!==r.result.count)fail('回收清单数量不符');
 return items;
}

// Allow only files in the sealed manifest of the displayed turn. A partial
// export requires its own explicit receipt. It is never a completed answer.
const receipt=z.object({reply:z.int().nonnegative(),partial:z.literal(true).optional(),
 expected_version:z.int().positive().optional(),manifest:z.string().optional()});
function exportedItems(r:RecordJob,q:z.infer<typeof receipt>){
 const eligible=q.partial?['interrupted','closed','failed'].includes(r.status)&&r.result?.partial===true&&
  q.expected_version===r.event&&q.manifest===r.result.manifest_sha256:
  ['completed','answered','sleeping'].includes(r.status)&&!r.result?.partial;
 if((r.reply??0)!==q.reply||!eligible||r.result?.export_error||!r.job.output.includes('artifacts')||
    !r.result?.manifest_sha256)fail('成果未就绪或答复已更新，请刷新后再下载');
 return sealedArtifacts(r);
}
export function exportedPatch(r:RecordJob,request:unknown){
 const q=z.strictObject({id:z.uuid(),reply:z.int().nonnegative(),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).parse(request);
 if(q.id!==r.id||q.reply!==r.reply||!['completed','answered','sleeping'].includes(r.status)||
    !r.job.output.includes('patch')||r.result?.partial||r.result?.export_error||r.result?.patch_sha256!==q.sha256)
  fail('本轮补丁已变化，请重新核对');
 const data=load(path.join(folder(r),'changes.patch'),8388608);
 if(sha256(data)!==q.sha256)fail('补丁哈希不一致，请重新核对');
 return {name:'changes.patch',data};
}
export function exportedArchive(r:RecordJob,request:unknown){
 const q=receipt.extend({id:z.uuid(),expected_version:z.int().positive(),
  manifest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(request);
 if(q.id!==r.id||r.event!==q.expected_version||q.manifest!==r.result?.manifest_sha256)
  fail('本轮清单已变化，请重新核对');
 const items=exportedItems(r,q);
 const root=folder(r);
 return changesArchive({kind:q.partial?'interrupted':'reply',id:q.id,reply:q.reply,source:q.manifest,
  excluded:r.result.excluded},items,item=>load(path.join(root,'files',item.file),item.bytes));
}
export function openExport(r:RecordJob,request:unknown){
 const q=receipt.parse(request);
 const root=folder(r);
 const items=exportedItems(r,q);
 const read=(name:string,hash:string)=>{
  const entry=items.find(item=>item.file===name);
  if(!entry||entry.status==='deleted'||entry.sha256!==hash)fail('请选择本轮清单中的原始文件');
  const file=safeName(entry.file);
  const data=load(path.join(root,'files',file),entry.bytes);
  if(data.length!==entry.bytes||sha256(data)!==entry.sha256)fail('文件已变化，请重新核对成果');
  return {name:path.basename(file),data};
 };
 return {items,read};
}
export function exportedArtifact(r:RecordJob,request:unknown){
 const q=receipt.extend({file:z.string().min(1).max(200),
  sha256:z.string().regex(/^[a-f0-9]{64}$/)}).parse(request);
 return openExport(r,q).read(q.file,q.sha256);
}

// A synchronization can extend the task after the answer has been sealed.
// The first such publication pins the prefix against which it was exported.
export function answerBase(r:RecordJob,current:Files,lazy=false,count=answerInputLayers(r)){
 if(count===undefined)return current;
 const layers=r.context?.workspaceLayers??[];
 if(!Number.isSafeInteger(count)||count<0||count>layers.length)fail('答复输入版本无效');
 if(count===layers.length)return current;
 return snapshot({...r,context:{...r.context,workspaceLayers:layers.slice(0,count)}},{lazy});
}

// Reconstruct a separate copy. Never trust the path in a worker response or apply a patch.
export function inspect(r:RecordJob,base:Files){
 return reconstruct(r,base,false);
}
// Verify every historical artifact (even superseded ones), then replay
// only changes that were not replaced by an accepted synchronization.
export function currentCopy(r:RecordJob,base:Files){
 return resumeCopy(r,base,false);
}
function resumeCopy(r:RecordJob,base:Files,offline:boolean){
 const count=answerInputLayers(r);
 const input=answerBase(r,base,!!r.result?.patch_sha256||!r.result?.patch,count);
 const verified=reconstruct(r,input,offline);
 if(count===undefined||input===base)return verified;
 const newer=syncedSince(r,count);
 const changes=verified.changes.filter(c=>!newer.has(c.file));
 const files:Files=new Map(base);
 for(const {file,status} of changes){
  if(status==='deleted')files.delete(file);
  else{
   const bytes=verified.files.get(file);
   if(bytes)files.set(file,bytes);
  }
 }
 if(verified.files.copy_report)files.copy_report=verified.files.copy_report;
 return {...verified,files,changes};
}
// File integrity and answer acceptance are separate. Offline continuation
// can consume the sealed files of a stopped turn without certifying its tests.
export function interruptedExport(r:RecordJob,base:Files){
 if(r.status!=='interrupted'||r.pid||!r.result?.manifest_sha256||!r.result?.folder)
  fail('缺少可核对的离线成果清单');
 const {files,unverified}=resumeCopy(r,base,true);
 if(unverified.length)fail(unverified[0]);
 return files;
}
function reconstruct(r:RecordJob,base:Files,offline:boolean){
 const result=r.result, files:Files=new Map(base);
 const changes:{file:string,status:string,base:string|null,sha256:string|null,bytes:number}[]=[];
 const unverified:string[]=[];
 if(result?.export_error||!offline&&(result?.partial||!['completed','answered','sleeping'].includes(r.status)))
  unverified.push('没有完整的最终答复或导出失败');
 if(result?.excluded)unverified.push('有未回收文件，未确认删除项，请核对工作副本');
 if(!result?.folder){
  if(r.job.workspace!=='text'||result?.count)unverified.push('缺少成果清单');
  return {files,changes,unverified,patch_sha256:null,manifest_sha256:null};
 }
 const root=folder(r);
 const raw=load(path.join(root,'manifest.json'),1024*1024);
 const m=checkedManifest(raw,r);
 if(m.artifacts.length!==result.count||m.skipped!==result.patchSkipped)fail('产物清单已变更');
 const sealed=result.manifest_sha256;
 if(sealed&&sealed!==sha256(raw))fail('清单哈希不一致');
 const preview=z.array(artifact).parse(result.artifacts);
 if(preview.length!==Math.min(50,result.count)||
    JSON.stringify(preview)!==JSON.stringify(m.artifacts.slice(0,50)))fail('产物与任务记录不符');
 if(!sealed&&result.count>preview.length)unverified.push('超出已保存的成果摘要，缺少全量清单哈希');
 const seen=new Set<string>();
 const names=new Map([...base.keys()].map(n=>[key(n),n]));
 let total=0;
 for(const {file,status,bytes,sha256:hash} of m.artifacts){
  const k=key(file),a=base.get(file);
  if(seen.has(k)||(names.has(k)&&names.get(k)!==file))fail('成果路径重复或大小写冲突');
  seen.add(k);
  if((status==='added')!==!a)fail('变更与基线不符');
  if(status==='deleted'){
   if(bytes||hash)fail('删除记录异常');
   files.delete(file);
  }else{
   if(!/^[a-f0-9]{64}$/.test(hash)||hash===digest(a)||(total+=bytes)>67108864)fail('产物哈希或容量异常');
   if(!r.job.output.includes('artifacts'))unverified.push('未保存原产物 '+file);
   else{
    const b=load(path.join(root,'files',file),bytes);
    if(b.length!==bytes||sha256(b)!==hash)fail('产物已变更，需要主端重新审查');
    addWarning(files,checkStoredContent(b,file));
    files.set(file,b);
   }
  }
  changes.push({file,status,base:digest(a),sha256:hash||null,bytes});
 }
 const patch_sha256=result.patch?sha256(load(path.join(root,'changes.patch'),8388608)):null;

 if(r.job.output.includes('patch')&&changes.length&&!m.skipped&&!unverified.length&&!result.patch_sha256){
  // Old manifests do not bind the patch. Rebuild it from the checked copies.
  let expected='';
  for(const {file} of changes){
   const a=base.get(file),b=files.get(file);
   const left=a?textFile(a):'',right=b?textFile(b):'';
   if(left===undefined||right===undefined||left.length+right.length>300000||expected.length>1000000)
    fail('补丁与清单范围不一致');
   const patch=createTwoFilesPatch(a?'a/'+file:'/dev/null',b?'b/'+file:'/dev/null',left,right,'','',
    {maxEditLength:1500,timeout:300});
   if(!patch)fail('无法独立核实补丁');
   expected+=patch;
  }
  if(sha256(expected)!==patch_sha256)fail('补丁与回收文件不一致');
 }
 if(result.patch_sha256&&result.patch_sha256!==patch_sha256)fail('补丁哈希不一致');
 return {files,changes,unverified,patch_sha256,manifest_sha256:sha256(raw)};
}

export function followupCopy(r:RecordJob,base=snapshot(r)){
 const {files,unverified}=currentCopy(r,base);
 if(unverified.length)fail(unverified[0]);
 // A registered project is bound to the reviewed encrypted snapshot.
 // Later host edits must neither enter nor invalidate the sleeping copy.
 if(r.job.network!=='disabled'&&r.job.bundle&&!r.context?.workspaceVersion){
  const allowed=inputs(r.job);
  if(files.size!==allowed.size||[...files].some(([f,b])=>!equalContent(allowed.get(f),b)))
   fail('联网副本已变化，需重新审核');
 }
 return files;
}

type Summary='passed'|'empty'|'failed'|'truncated'|'unknown';
type Evidence={command:string,code:number|null,timeout:boolean|null,finished:boolean,
 execution_id?:string,arguments_sha256?:string,result_sha256?:string,matched:boolean,
 summary:Summary,empty_suite:boolean,stale:boolean};
// Accept only explicit, simple test invocations. Never run the recorded command.
const suite=/^(?:node --test|npm (?:run )?test|pnpm test|yarn test|pytest|python3? -m (?:pytest|unittest)|cargo test|go test|vitest run)(?: [A-Za-z0-9_./:@=+-]+)*$/;
function requestedTest(command:string){
 return suite.test(command)&&!command.includes('..')&&
  !/(?:^| )--?(?:help|version|h|list|collect-only|dry-run|if-present|passWithNoTests|no-run|test-list-tests)(?: |$|=)/i.test(command)&&
  (!/ --?v(?: |$|=)/i.test(command)||/^(?:go test|pytest|python3? -m |cargo test)/.test(command)&&/ -v(?: |$)/.test(command));
}

// An exit code of zero also covers all-skipped suites. Require a positive
// result from the requested runner, independent of the command receipts.
function testSummary(t:{command:string,stdout?:unknown,stderr?:unknown,truncated?:unknown}):Summary{
 if(t.truncated!==undefined&&t.truncated!==false)return 'truncated';
 if(!requestedTest(t.command)||[t.stdout,t.stderr].some(x=>x!=null&&typeof x!=='string'))return 'unknown';
 const text=stripVTControlCharacters([t.stdout,t.stderr].join('\n')).replace(/\r\n?/g,'\n');
 const wrapper=/^(?:npm|pnpm|yarn) /.test(t.command);
 if(wrapper||t.command.startsWith('node --test')){
  // Node's spec and TAP reporters give separate pass, skip, TODO and failure counts.
  const counts=new Map<string,number>();
  for(const [,key,n] of text.matchAll(/^(?:#|ℹ)[ \t]+(tests|pass|fail|cancelled|skipped|todo)[ \t]+(\d+)[ \t]*$/gm)){
   if(counts.has(key)||!Number.isSafeInteger(Number(n)))return 'unknown';
   counts.set(key,Number(n));
  }
  if(counts.size){
   if(counts.get('fail')||counts.get('cancelled'))return 'failed';
   const total=counts.get('tests'),passed=counts.get('pass');
   if(total===0||passed===0)return 'empty';
   if(!total||!passed||!counts.has('fail'))return 'unknown';
   return total===passed+(counts.get('skipped')??0)+(counts.get('todo')??0)?'passed':'unknown';
  }
 }
 if(wrapper||/^(?:vitest run|pytest|python3? -m pytest)/.test(t.command)){
  const javascript=wrapper||t.command.startsWith('vitest run');
  const python=wrapper||/^(?:python3? -m )?pytest\b/.test(t.command);
  const summaries=text.split('\n').map(line=>line.trim()).filter(line=>
   javascript&&/^Tests(?::|\s)\s*\d+ /.test(line)||
   python&&/^(?:=+\s*)?\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected)\b.*\bin \d+(?:\.\d+)?s\b/.test(line));
  if(summaries.some(s=>/\b[1-9]\d* (?:failed|errors?)\b/i.test(s)))return 'failed';
  if(summaries.some(s=>/\b[1-9]\d* passed\b/.test(s)))return 'passed';
  if(summaries.length||/no tests? (?:ran|found)|collected 0 items/i.test(text))return 'empty';
 }
 if(/^python3? -m unittest(?: |$)/.test(t.command)){
  const total=/^Ran (\d+) tests? in /m.exec(text);
  if(/^FAILED\b/m.test(text))return 'failed';
  const ok=/^OK(?: \(([^)\n]*)\))?$/m.exec(text);
  if(total&&ok){
   let passed=Number(total[1]);
   for(const [,n] of (ok[1]??'').matchAll(/(?:skipped|expected failures)=(\d+)/g))passed-=Number(n);
   return passed>0?'passed':'empty';
  }
 }
 if(t.command.startsWith('cargo test')){
  let passed=false,ran=false;
  for(const [,status,n,failed] of text.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed\b/gm)){
   if(status==='FAILED'||Number(failed))return 'failed';
   ran=true;if(Number(n))passed=true;
  }
  if(ran)return passed?'passed':'empty';
 }
 if(t.command.startsWith('go test')){
  if(/^(?:FAIL\b|--- FAIL:)/m.test(text))return 'failed';
  if(/^--- PASS:/m.test(text)&&/^PASS$/m.test(text))return 'passed';
  if(/(^--- SKIP:|\[no tests? (?:files|to run)\])/m.test(text))return 'empty';
 }
 return 'unknown';
}
function testsFor(r:RecordJob){
 const result=r.result;
 let rows:any[]=Array.isArray(result?.evidence)?result.evidence:[];
 if(result?.folder&&r.job.output.includes('test_report')){
  const raw=load(path.join(folder(r),'tests.json'),8388608);
  const report:unknown=JSON.parse(raw.toString());
  if(!Array.isArray(report))fail('测试记录格式异常');
  if(result.tests_sha256){
   if(result.tests_sha256!==sha256(raw))fail('测试报告已变更');
   rows=report;
  }else if(rows.length&&JSON.stringify(report.slice(-rows.length))!==JSON.stringify(rows))fail('测试记录与回执不一致');
 }
 const tests:Evidence[]=[];
 const pending=new Map<string,{command:string,hash:string}>();
 const seen=new Set<string>(),duplicates=new Set<string>();
 const hash=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:undefined;
 const sdk=r.backend==='sdk'&&!!result?.folder&&!!result?.tests_sha256&&r.job.output.includes('test_report');
 for(const t of rows){
  if(t?.tool==='write_file'||t?.tool==='edit_file'||t?.tool==='apply_patch'||(t?.tool==='run'||sdk)&&(typeof t?.command!=='string'||!requestedTest(t.command))){
   for(const prior of tests)prior.stale=true;
   pending.clear();
  }
  if(!t||typeof t.command!=='string'||(t.tool&&t.tool!=='run'))continue;
  const id=typeof t.execution_id==='string'&&/^[a-f0-9]{32}$/.test(t.execution_id)?t.execution_id:undefined;
  const args=hash(t.arguments_sha256),out=hash(t.result_sha256);
  if(id&&t.state==='started'&&args){
   if(seen.has(id))duplicates.add(id);
   seen.add(id);pending.set(id,{command:t.command,hash:args});
   continue;
  }
  const start=id?pending.get(id):undefined;
  const matched=sdk&&!t.tool&&t.state===undefined||!!(start&&out&&start.command===t.command&&start.hash===args);
  if(id){
   if(!start&&seen.has(id))duplicates.add(id);
   seen.add(id);pending.delete(id);
  }
  const summary=testSummary(t);
  tests.push({command:clean(t.command).slice(0,1400),stale:false,matched:matched&&!t.uncertain,
   execution_id:id,arguments_sha256:args,result_sha256:out,
   summary,empty_suite:summary==='empty',
   code:Number.isInteger(t.code)?t.code:null,
   timeout:typeof t.timeout==='boolean'?t.timeout:null,finished:t.state==='finished'||(!t.tool&&t.state===undefined)});
 }
 for(const t of tests){
  if(t.execution_id&&duplicates.has(t.execution_id))t.matched=false;
  if(pending.size)t.stale=true;
 }
 return tests;
}

export function review(r:RecordJob,commands:string[]=[],scope?:string[]){
 const base=answerBase(r,snapshot(r));
 commands.forEach(checkText);
 const {files,changes,unverified,patch_sha256,manifest_sha256}=inspect(r,base);
 if(r.result?.patchSkipped)unverified.push('补丁未覆盖全部变更');
 // Browser uploads and explicit handoffs have no addressable source
 // directory. They can be compared only with the submitted snapshot.
 const detached=projectAccess(r).notice;
 const comparison=r.job.bundle&&!detached?'inbox':'snapshot';
 const current=comparison==='inbox'?inputs(r.job):base;
 if(detached)unverified.push('工作区授权已变化，仅与原副本比较，未核对本机文件');
 const aliases=new Map([...current.keys()].map(file=>[key(file),file]));
 const conflicts=changes.filter(c=>{
  const alias=aliases.get(key(c.file));
  if(alias&&alias!==c.file)return true;
  const now=digest(current.get(c.file));
  return now!==c.base&&now!==c.sha256;
 }).map(c=>c.file);
 if(conflicts.length)unverified.push('当前副本与提交存在冲突');
 if(r.job.role==='reviewer'&&changes.length)unverified.push('只读审查出现写入');
 if(!scope)unverified.push('未指定变更范围');
 else{
  const allowed=new Set(scope.map(f=>safeName(f)));
  for(const c of changes)if(!allowed.has(c.file))unverified.push('超出范围 '+c.file);
 }
 const tests=testsFor(r);
 const issues=new Set<string>();
 const description={
  empty:'测试没有实际通过的用例',failed:'测试摘要含失败或取消',truncated:'测试输出已截断',
  unknown:'无法从输出核对通过的测试数量'
 };
 const verified_commands=commands.filter(command=>{
  const last=tests.findLast(t=>t.command===command);
  if(last&&last.summary!=='passed')issues.add(description[last.summary]);
  return requestedTest(command)&&last?.matched&&last.finished&&last.summary==='passed'&&!last.stale&&last.code===0&&last.timeout===false;
 });
 const tests_passed=commands.length>0&&verified_commands.length===commands.length;
 if(!tests_passed)unverified.push('缺少指定测试的可信成功记录',...issues);
 if(!r.result?.answer)unverified.push('缺少答复');
 if(r.context?.terminal?.uncertain||r.context?.terminal?.pending?.length||
    ['started','uncertain'].includes(r.context?.sdkExecution?.state))unverified.push('存在待核对的工具执行');
 const tests_sha256=r.result?.tests_sha256??null;
 const decision=decisionFor(r);
 return {baseline:r.staged,comparison,copy_report:files.copy_report,tests_sha256,verified_commands,manifest_sha256,patch_sha256,patch_skipped:r.result?.patchSkipped,
  changes,conflicts,scope,commands,tests,tests_passed,unverified,verified:!unverified.length,
  answered:!!r.result?.answer&&!r.result.partial&&['answered','completed','sleeping'].includes(r.status),
  executed:tests.some(t=>t.finished&&t.code!==null),
  decision,user_accepted:decision?.decision==='accepted',applied:false};
}
