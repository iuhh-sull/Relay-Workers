import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {createTwoFilesPatch} from 'diff';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';

const tmp=fs.mkdtempSync(path.resolve('test/DEV-05/migration-'));
const previous=process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA=tmp;
const settings={providers:{sim:{baseURL:'https://example.invalid/v1',secret:'WORKER_SIM_KEY',model:'sim'},
 offline:{baseURL:'https://example.invalid/v1',secret:'WORKER_OFFLINE_KEY',model:'offline',backend:'sdk'}},
 roles:{general:'通用角色'}};
const write=(file,object)=>fs.writeFileSync(file,JSON.stringify(object));
const entry=path.join(tmp,'entry.mjs');
write(path.join(tmp,'profiles.json'),settings);
const output=await build({stdin:{contents:`
 export * from './src/compatibility/index.ts';
 export {store,closeStorage} from './src/storage/database.ts';
 export {state} from './src/policy.ts';`,resolveDir:process.cwd(),loader:'ts'},
 bundle:true,platform:'node',format:'esm',packages:'external',write:false});
fs.writeFileSync(entry,output.outputFiles[0].contents);
const m=await import(pathToFileURL(entry));
assert.equal(m.state,path.join(tmp,'CodexWorkersV2'));
after(()=>{
 m.closeStorage();
 if(previous===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=previous;
 fs.rmSync(tmp,{recursive:true,force:true});
});
const hash=b=>createHash('sha256').update(b).digest('hex');
function fixture(backend='codex'){
 const root=fs.mkdtempSync(path.join(tmp,'export-')),id=randomUUID();
 const sdk=backend==='sdk',provider=sdk?'offline':'sim';
 const dir=path.join(root,'jobs',id),out=sdk?dir:path.join(dir,'turns','1');
 fs.mkdirSync(path.join(out,'files'),{recursive:true});
 write(path.join(root,'profiles.json'),settings);
 const snapshot=JSON.stringify([['note.txt',Buffer.from('before').toString('base64')]]);
 fs.writeFileSync(path.join(dir,'snapshot.json'),snapshot);
 const value=Buffer.from('after');
 const row={file:'note.txt',status:'modified',sha256:hash(value),bytes:value.length};
 const file=path.join(out,'files',row.file);
 fs.writeFileSync(file,value);
 const job={task:'旧任务示例',role:'general',provider,approved_providers:[provider],classification:'public',workspace:'isolated-copy'};
 const stamp=new Date().toISOString();
 const task={id,job,model:'sim',backend,provider,status:'running',created:stamp,updated:stamp,
  revision:1,event:1,reply:sdk?0:1,staged:hash(snapshot),meter:{turns:1,used:10,tools:0},pid:99999999,
  result:{folder:'ignored-path',answer:'旧任务答复',artifacts:[row],count:1,patch:true,patchSkipped:0,
   verified_exit_zero:true,tests:sdk?[{code:0,timeout:false}]:undefined}};
 const metadata=path.join(dir,'task.json');
 write(metadata,task);
 write(path.join(dir,'events.jsonl'),{event:1,phase:'running'});
 write(path.join(out,'manifest.json'),{artifacts:[row],skipped:0});
 write(path.join(out,'tests.json'),[{command:'DO_NOT_EXECUTE',code:0,timeout:false}]);
 fs.writeFileSync(path.join(out,'changes.patch'),createTwoFilesPatch('a/note.txt','b/note.txt','before','after','',''));
 fs.writeFileSync(path.join(dir,'waiting.pid'),'unchanged');
 return {dir,id,file,metadata,root,task,out};
}
const call=(...args)=>m.legacyArchive(args);
function snapshot(root){
 return fs.readdirSync(root,{recursive:true}).sort().map(name=>{
  const file=path.join(root,name);
  return [name,fs.statSync(file).isDirectory()?'dir':hash(fs.readFileSync(file))];
 });
}
test('旧版目录只读检查，归档、重复导入及跨重启校验，不对运行中任务发起操作',()=>{
 const {id,root}=fixture(),before=snapshot(root);
 const preview=call('inspect',root);
 assert.equal(fs.existsSync(m.state),false);
 assert.equal(preview.files,8);
 const a=call('import',root);
 assert.equal(a.archive,preview.archive);
 assert.equal(a.reused,false);
 assert.equal(a.jobs[0].patches_checked,1);
 assert.deepEqual(call('list').archives,[a.archive]);
 assert.equal(a.config_sha256,hash(fs.readFileSync(path.join(root,'profiles.json'))));
 assert.equal(a.jobs[0].checked,1);
 assert.equal(call('import',root).reused,true);
 assert.deepEqual(snapshot(root),before);
 assert.equal(m.store().db.prepare('SELECT count(*) AS n FROM tasks').get().n,0);
 assert.equal(JSON.stringify(m.store().db.prepare('SELECT * FROM meta').all()).includes('旧任务示例'),false);
 m.closeStorage();
 assert.ok(call('verify',a.archive).integrity_checked);
 const shown=call('show',a.archive,id);
 assert.equal(shown.detail.answer,'旧任务答复');
 assert.equal(shown.detail.phase,'running');
 assert.equal(shown.detail.evidence_verified,false);
 assert.equal(shown.executed,false);
 assert.equal(JSON.stringify(shown).includes('ignored-path'),false);
 assert.equal(JSON.stringify(shown).includes('DO_NOT_EXECUTE'),false);
 assert.throws(()=>call('show',a.archive,randomUUID()));
 assert.throws(()=>call('inspect',m.state));
});
test('SDK 根目录、配置绑定、快照、成果和测试记录校验',()=>{
 const {root,file,dir,out,metadata,task}=fixture('sdk');
 assert.equal(call('inspect',root).jobs[0].checked,1);
 const patch=path.join(out,'changes.patch'),original=fs.readFileSync(patch);
 fs.appendFileSync(patch,'changed');
 assert.throws(()=>call('import',root),/补丁/);
 fs.writeFileSync(patch,original);
 const profile=path.join(root,'profiles.json');
 const cfg=structuredClone(settings);
 cfg.providers.offline.secret='UNKNOWN';
 write(profile,cfg);
 assert.throws(()=>call('import',root),/配置/);
 write(profile,settings);
 fs.writeFileSync(file,'wrong');
 assert.throws(()=>call('import',root),/哈希/);
 fs.writeFileSync(file,'after');
 write(metadata,{...task,id:randomUUID()});
 assert.throws(()=>call('inspect',root),/任务编号/);
 write(metadata,task);
 write(path.join(out,'tests.json'),[{code:1,timeout:false}]);
 assert.throws(()=>call('import',root),/摘要/);
 write(path.join(out,'tests.json'),[{code:0,timeout:false}]);
 write(path.join(dir,'snapshot.json'),[]);
 assert.throws(()=>call('import',root),/快照/);
});
test('拒绝链接、目录外路径和篡改后的加密归档',()=>{
 const {file,root,out}=fixture();
 fs.unlinkSync(file);
 const outside=path.join(tmp,'sample.txt');
 fs.writeFileSync(outside,'after');
 fs.linkSync(outside,file);
 assert.throws(()=>call('import',root),/链接/);
 fs.unlinkSync(file);
 if(process.platform!=='win32'){
  fs.symlinkSync(outside,file);
  assert.throws(()=>call('inspect',root),/链接/);
  fs.unlinkSync(file);
 }
 fs.writeFileSync(file,'after');
 const a=call('import',root);
 m.store().db.prepare("UPDATE meta SET value='damaged' WHERE key=?").run('legacy-v1:'+a.archive+':0');
 assert.throws(()=>call('verify',a.archive),/认证/);
 assert.throws(()=>call('import',root),/认证/);
 write(path.join(out,'manifest.json'),{artifacts:[{file:'../note.txt',bytes:5,status:'added',sha256:hash('after')}],skipped:0});
 assert.throws(()=>call('inspect',root));
});
