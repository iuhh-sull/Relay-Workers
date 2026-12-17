import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {after,test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const base=fs.mkdtempSync(path.join(import.meta.dirname,'.project-source-'));
after(()=>fs.rmSync(base,{recursive:true,force:true}));
const outfile=path.join(base,'runtime','reader.mjs');
await build({stdin:{contents:`
 export {readProjectSource} from './src/permissions/project-source.ts';
 export {readBundle,checkStoredContent} from './src/permissions/bundle.ts';
 export {addWarning,addRestricted} from './src/permissions/copy-report.ts';
 `,resolveDir:process.cwd()},outfile,format:'esm',platform:'node',
 bundle:true,packages:'external',target:'node24',define:{'process.env.LOCALAPPDATA':JSON.stringify(path.join(base,'control'))}});
const {readProjectSource:read,readBundle,checkStoredContent,addWarning,addRestricted}=await import(pathToFileURL(outfile).href);
const project=()=>fs.mkdtempSync(path.join(base,'workspace-'));
function write(folder,name,data='safe'){
 const dest=path.join(folder,name);
 fs.mkdirSync(path.dirname(dest),{recursive:true});
 fs.writeFileSync(dest,data);
 return dest;
}
const pick=(...names)=>({selected:names.map(file=>({file}))});

test('本机项目导入 · 应用各级忽略，项目说明先预览后选择，不写回项目',()=>{
 const p=project();
 write(p,'.gitignore','*.cache\nnode_modules/\n');
 write(p,'.relayignore','renders/\n');
 write(p,'.relayprivacy','src/private.txt\n');
 write(p,'src/.gitignore','ignored.js\n!private.txt\n');
 for(const file of ['src/ignored.js','src/private.txt','local.cache','renders/huge.bin','extra.js','node_modules/a.js',
  '.env','src/safe.ts','AGENTS.md','RULES.md','rules/style.md','skills/hello/SKILL.md'])write(p,file);
 const memory=write(p,'MEMORY.md','内容\n'.repeat(2000));
 const before=fs.readdirSync(p,{recursive:true});
 const preview=read(p,{ignore:'extra.js'});
 assert.deepEqual([...preview.files.keys()],['src/safe.ts']);
 assert.equal(preview.bytes,4);
 assert.equal(preview.skipped.ignored,11);
 assert.deepEqual(preview.notes.map(n=>n.file),['AGENTS.md','MEMORY.md','RULES.md','rules/style.md','skills/hello/SKILL.md']);
 assert.equal(preview.notes[1].truncated,true);
 assert.equal(preview.notes[1].text.length,4096);
 const imported=read(p,{expectedIdentity:preview.identity,notes:['AGENTS.md','MEMORY.md'],ignore:'extra.js'});
 assert.deepEqual([...imported.files.keys()],['AGENTS.md','MEMORY.md','src/safe.ts']);
 assert.deepEqual(imported.files.get('MEMORY.md'),fs.readFileSync(memory));
 assert.deepEqual(fs.readdirSync(p,{recursive:true}),before);
 assert.throws(()=>read(p,{notes:['extra.js']}),/说明/);
 assert.throws(()=>read(p,{notes:['unknown/AGENTS.md']}),/说明/);
});

test('大工程 · 优先代码和指定说明，超限文件不打开，生成规则可复用',t=>{
 const p=project();
 const big=write(p,'models/review [1].blend');
 // POSIX supports a sparse test asset. Avoid reserving GiB of space on Windows.
 fs.truncateSync(big,process.platform==='win32'?32*1024**2+1:6*1024**3+300*1024**2);
 for(let i=0;i<504;i++)write(p,'assets/'+i+'.png',Buffer.of(0,1,2));
 write(p,'z-module/test.ts');
 write(p,'AGENTS.md');
 const open=fs.openSync;
 const opened=[];
 t.mock.method(fs,'openSync',(...args)=>{opened.push(args[0]);return open(...args)});
 const {files,skipped,ignore}=read(p,{notes:['AGENTS.md']});
 assert.equal(files.size,500);
 assert.deepEqual([...files.keys()].slice(0,2),['AGENTS.md','z-module/test.ts']);
 assert.deepEqual(skipped,{ignored:0,oversize:1,limit:6,unsafe:0});
 assert.equal(opened.length,500);
 assert.ok(!opened.includes(big));
 assert.throws(()=>read(p,pick('models/review [1].blend')),/32 MiB/);
 assert.ok(!opened.includes(big));
 const filtered=read(p,{ignore,notes:['AGENTS.md']});
 assert.deepEqual(filtered.files,files);
 assert.deepEqual(filtered.skipped,{ignored:7,oversize:0,limit:0,unsafe:0});
 assert.ok(!fs.existsSync(path.join(p,'.relayignore')));
});

test('大工程 · 两个 32 MiB 文件可用，超过累计 64 MiB 后不再打开额外材料',t=>{
 const p=project();
 for(const file of ['a.bin','b.bin'])fs.truncateSync(write(p,file),32*1024**2);
 const extra=write(p,'c.bin',Buffer.of(0));
 const open=fs.openSync,opened=[];
 t.mock.method(fs,'openSync',(...args)=>{opened.push(args[0]);return open(...args)});
 const copy=read(p);
 assert.equal(copy.files.size,2);
 assert.equal(copy.bytes,64*1024**2);
 assert.equal(copy.skipped.limit,1);
 assert.equal(copy.ignore,'/c.bin\n');
 assert.ok(!opened.includes(extra));
});

test('已打开的文件被替换时不提交旧内容',t=>{
 const p=project(),name=write(p,'main.js');
 const open=fs.openSync;
 let changed=false;
 t.mock.method(fs,'openSync',(...args)=>{
  if(!changed&&args[0]===name){
   changed=true;
   fs.renameSync(name,path.join(p,'old.js'));
   write(p,'main.js','same');
  }
  return open(...args);
 });
 assert.throws(()=>read(p,pick('main.js')),/变化/);
});

test('指定文件 · 只读清单和父级忽略规则，拒绝摘要变化、重名、越界和漏选说明',t=>{
 const p=project();
 write(p,'lib/.relayprivacy','local.ts');
 write(p,'lib/local.ts');
 const file=write(p,'lib/task.ts');
 write(p,'lib/sibling.ts');
 write(p,'AGENTS.md');
 write(p,'unrelated/.relayignore',Buffer.of(0));
 const readdir=t.mock.method(fs,'readdirSync',()=>{throw Error('unexpected readdir')});
 const open=fs.openSync,opened=[];
 t.mock.method(fs,'openSync',(...args)=>{opened.push(args[0]);return open(...args)});
 const selected=[{file:'lib/task.ts',sha256:createHash('sha256').update('safe').digest('hex')}];
 const copy=read(p,{selected,notes:['AGENTS.md']});
 assert.deepEqual([...copy.files.keys()],['lib/task.ts']);
 assert.deepEqual(copy.notes,[]);
 assert.deepEqual(opened,[path.join(p,'lib/.relayprivacy'),file]);
 assert.throws(()=>read(p,pick('lib/local.ts')),/忽略/);
 assert.throws(()=>read(p,pick('lib/task.ts','lib/Task.ts')),/重复/);
 assert.throws(()=>read(p,pick('../file.txt')),/路径/);
 assert.throws(()=>read(p,pick('AGENTS.md')),/勾选/);
 assert.throws(()=>read(p,pick('unavailable.js')),/读取/);
 assert.deepEqual([...read(p,{...pick('AGENTS.md'),notes:['AGENTS.md']}).files.keys()],['AGENTS.md']);
 write(p,'lib/task.ts','changed');
 assert.throws(()=>read(p,{selected}),/变化/);
 assert.throws(()=>read(p,pick()),/500/);
 assert.equal(readdir.mock.callCount(),0);
});

test('项目范围 · 拒绝根目录、运行与数据目录，目录替换后旧授权失效',()=>{
 const p=project();
 for(const target of [base,path.dirname(outfile),path.join(base,'control'),path.join(base,'control','CodexWorkersV2','jobs'),
  path.parse(base).root,'workspace',p+'/../other','//server/share'])
  assert.throws(()=>read(target),/普通项目文件夹/);
 const before=read(p);
 assert.match(before.identity,/^[a-f0-9]{64}$/);
 write(p,'main.js');
 assert.equal(read(p,{expectedIdentity:before.identity}).files.size,1);
 fs.renameSync(p,p+'-old');
 fs.mkdirSync(p);
 assert.throws(()=>read(p,{expectedIdentity:before.identity}),/更换/);
});

test('本机筛选 · 内容只告警，链接、受限路径和未知二进制仍拒绝，分块快照完整校验',()=>{
 const p=project(),other=project();
 write(p,'src.ts');
 write(p,'AGENTS.md','contact=sample@example.org');
 write(p,'clip.bin',Buffer.from('\0contact=sample@example.org'));
 write(p,'unknown.raw',Buffer.of(0,42));
 write(p,'auth.json');
 const external=write(other,'info.txt');
 fs.linkSync(external,path.join(p,'hard.txt'));
 fs.symlinkSync(other,path.join(p,'redirect'),'junction');
 const r=read(p);
 assert.deepEqual([...r.files.keys()],['src.ts','clip.bin']);
 assert.equal(r.skipped.unsafe,4);
 assert.equal(r.restricted_count,4);
 assert.deepEqual(r.restricted.map(v=>v.reason).sort(),['link','link','path','unsupported']);
 assert.deepEqual(r.warnings,[{file:'clip.bin',reason:'identity'}]);
 assert.equal(r.notes[0].file,'AGENTS.md');
 const enabled=read(p,{notes:['AGENTS.md']});
 assert.equal(enabled.warning_count,2);
 assert.equal(enabled.files.get('AGENTS.md').toString(),'contact=sample@example.org');
 assert.equal(enabled.files.copy_report.warnings,enabled.warnings);
 assert.deepEqual(enabled.warnings[0],{file:'AGENTS.md',reason:'identity',line:1,column:9});
 assert.doesNotMatch(JSON.stringify(enabled.files.copy_report),/sample@example/);
 assert.equal(read(p,pick('src.ts')).files.copy_report,undefined);
 assert.equal(read(p,pick('clip.bin')).files.get('clip.bin').length,27);
 for(const file of ['redirect/info.txt','hard.txt','unknown.raw','auth.json'])
  assert.throws(()=>read(p,pick(file)),/链接|二进制|路径/);
 assert.throws(()=>read(path.join(p,'redirect')),/普通项目文件夹/);
 fs.linkSync(external,path.join(p,'.relayprivacy'));
 assert.throws(()=>read(p),/忽略文件/);

 const fixed=project(),file='code.ts',text='first\npassword="synthetic-value"';
 write(fixed,'inbox/demo/'+file,text);
 const bundle=readBundle(fixed,{bundle:'demo',network:'disabled'});
 assert.equal(bundle.get(file).toString(),text);
 assert.deepEqual(bundle.copy_report.warnings,[{file,reason:'credentials',line:2,column:1}]);
 assert.throws(()=>readBundle(fixed,{bundle:'demo',network:'disabled',selected_files:[{file,sha256:'0'.repeat(64)}]}),/变化/);
 assert.equal(checkStoredContent(Buffer.from('sample@example.org'),file,true),undefined);
 assert.equal(checkStoredContent(Buffer.from([0,1]),'artifact.raw'),undefined);
 const streamed={*chunks(){
  yield Buffer.from('x\n'.repeat(5000)+'http://10.');
  yield Buffer.from('3.1.1/test');
 }};
 assert.deepEqual(checkStoredContent(streamed,file),{file,reason:'private_address',line:5001,column:1});
 assert.throws(()=>checkStoredContent({*chunks(){
  yield Buffer.from(text);yield Buffer.from('tail');throw Error('digest mismatch');
 }},file),/digest mismatch/);
 const all=new Map();
 for(let i=0;i<502;i++){
  addWarning(all,{file,reason:'identity'});
  addRestricted(all,{file,reason:'link'});
 }
 assert.deepEqual([all.copy_report.warnings.length,all.copy_report.restricted.length,
  all.copy_report.warning_count,all.copy_report.restricted_count],[500,500,502,502]);
});

test('本机筛选 · 无法解析的隐私规则必须停止导入',()=>{
 const p=project();
 write(p,'src/file.txt');
 write(p,'src/.relayprivacy',Buffer.of(0xfe,0xff));
 assert.throws(()=>read(p),/忽略文件/);
 assert.throws(()=>read(p,pick('src/file.txt')),/忽略文件/);
});
