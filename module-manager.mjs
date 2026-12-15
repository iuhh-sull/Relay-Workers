// Offline maintenance for an already installed Relay Workers 2.0 plugin.
// The package, catalog and cache are checked independently. No runtime code
// from a candidate is loaded and the tool never invokes the installer.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';

const base = import.meta.dirname;
const prefix = 'plugins/relay-workers/';
const core = '2.0.0';
const names = ['panel','client'];
const sum = 'SHA256SUMS';
const meta = 'modules.json';
const backupId = /^module-backup-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = data => Buffer.from(JSON.stringify(data,null,2)+'\n');
const ordered = data => [...data.keys()].sort();
const keys = data => JSON.stringify(ordered(data));
const equal = (a,b) => a?.equals(b) === true;
const belongs = (module,name) => module==='panel'? name.startsWith('panel/') : name==='client.mjs';
function requireThat(ok,message) { if(!ok)throw Error(message) }

function validateName(name) {
  requireThat(name && name.length<=300 && name.split('/').every(piece=>
    /^[a-z0-9._\u4e00-\u9fff-]+$/i.test(piece) && !piece.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(piece)), '校验清单包含不支持的文件名');
}
function regular(filename) {
  const info=fs.lstatSync(filename);
  requireThat(info.isFile()&&info.nlink===1&&!info.isSymbolicLink(), '需要无链接的普通文件');
  return info;
}
function directory(folder) {
  requireThat(path.isAbsolute(folder) && fs.lstatSync(folder).isDirectory(), '需要独立的本机目录');
  const canonical=fs.realpathSync.native(folder);
  const same=process.platform==='win32'?canonical.toLowerCase()===folder.toLowerCase():canonical===folder;
  requireThat(same, '目录含链接，已停止');
  return folder;
}
function readTree(folder) {
  const files=new Map(), seen=new Set();
  directory(folder);
  const check=path.join(folder,sum);
  requireThat(regular(check).size<1024*1024,'校验清单过长');
  const registered=new Set(fs.readFileSync(check,'utf8').trimEnd().split('\n').map(row=>row.slice(66)));
  let total=0;
  function visit(dir,head) {
    directory(dir);
    for (const file of fs.readdirSync(dir,{withFileTypes:true})) {
      const key=head+file.name, full=path.join(dir,file.name);
      validateName(key);
      requireThat(!seen.has(key.toLowerCase()) && seen.size<500, '文件重名或清单过长');
      seen.add(key.toLowerCase());
      if(file.isDirectory())visit(full,key+'/');
      else {
        requireThat(key===sum||registered.has(key),'存在未登记文件，请使用干净的解压目录');
        total+=regular(full).size;
        requireThat(total<=128*1024*1024,'运行包体积超过维护工具上限');
        files.set(key,fs.readFileSync(full));
      }
    }
  }
  visit(folder,'');
  return files;
}
function manifest(files) {
  return Buffer.from(ordered(files).filter(name=>name!==sum)
    .map(name=>hash(files.get(name))+'  '+name+'\n').join(''));
}
function verify(files) {
  const data=files.get(sum);
  requireThat(data?.length && data.at(-1)===10,'缺少有效的 SHA256SUMS');
  const found=new Set([sum]);
  for(const item of data.toString('utf8').slice(0,-1).split('\n')) {
    const digest=item.slice(0,64), key=item.slice(66);
    validateName(key);
    requireThat(item.slice(64,66)==='  ' && !found.has(key) && files.has(key) &&
      hash(files.get(key))===digest,'文件校验失败 '+key);
    found.add(key);
  }
  requireThat(found.size===files.size,'存在未登记文件');
  return files;
}
function plugin(files) {
  verify(files);
  for(const file of ['.codex-plugin/plugin.json','.mcp.json','server.mjs','demo.mjs','client.mjs',
    'panel/index.html','panel/app.js','panel/style.css',meta]){
    requireThat(files.has(file),'缺少 '+file+'，请核对是否需要重装');
  }
  const registration=JSON.parse(files.get('.codex-plugin/plugin.json'));
  const mcp=JSON.parse(files.get('.mcp.json'));
  const layout=JSON.parse(files.get(meta));
  requireThat(registration.name==='relay-workers' && registration.version===core &&
    Object.keys(mcp.mcpServers).join()==='relay-workers-v2' &&
    layout.schema===1 && layout.core===core,'版本或插件注册不匹配');
  requireThat(Number.isSafeInteger(layout.nodeMin) && layout.nodeMin>=24 &&
    Number(process.versions.node.split('.')[0])>=layout.nodeMin,'Node.js 版本不兼容');
  const modules={};
  for(const name of names) {
    const item=layout.modules[name];
    requireThat(typeof item?.version==='string' && /^\d+\.\d+\.\d+$/.test(item.version) &&
      item.requiresCore===core && Number.isSafeInteger(item.protocol) && item.protocol>0 &&
      item.protocol===layout.protocols[name],'组件版本或协议不匹配 '+name);
    const owned=new Map([...files].filter(([key])=>belongs(name,key)));
    modules[name]={...item,sha256:hash(manifest(owned)),files:owned.size};
  }
  return {files,layout,info:{core,nodeMin:layout.nodeMin,modules,sha256:hash(files.get(sum))}};
}
function release(files) {
  verify(files);
  for(const name of ['manage.ps1','Maintain-Module.ps1','module-manager.mjs']){
    requireThat(files.has(name),'请使用完整的解压包 '+name);
  }
  const items=new Map([...files].filter(([key])=>key.startsWith(prefix))
    .map(([key,data])=>[key.slice(prefix.length),data]));
  return {files,plugin:plugin(items)};
}
function sameLayout(active,candidate,module) {
  requireThat(keys(active.files)===keys(candidate.files),'插件文件清单变化，请改用整包迁移');
  for(const key of ['.codex-plugin/plugin.json','.mcp.json','THIRD-PARTY.txt']){
    if(active.files.has(key))requireThat(equal(active.files.get(key),candidate.files.get(key)),
      '注册或依赖声明变化，请整包更新 '+key);
  }
  requireThat(active.layout.protocols[module]===candidate.layout.protocols[module] &&
    active.layout.nodeMin===candidate.layout.nodeMin,'目标模块的协议或 Node 依赖不兼容');
}
function compose(local,active,candidate,module) {
  sameLayout(active,candidate,module);
  sameLayout(active,local.plugin,module);
  for(const [key,bytes] of active.files){
    if(key!==sum && key!==meta && !names.some(name=>belongs(name,key))){
      requireThat(equal(bytes,local.plugin.files.get(key)),'请从与已安装核心一致的包执行维护');
    }
  }
  const files=new Map(active.files);
  const layout=structuredClone(active.layout);
  layout.modules[module]=candidate.layout.modules[module];
  for(const [key,bytes] of candidate.files) {
    if(!belongs(module,key))continue;
    if(/\.(?:js|mjs)$/.test(key)){
      try {
        execFileSync(process.execPath,['--check','--input-type='+ (key.endsWith('.mjs')?'module':'commonjs')],
          {input:bytes,stdio:['pipe','ignore','pipe'],env:{},timeout:15000,windowsHide:true});
      } catch { throw Error('候选文件语法检查失败 '+key) }
    }
    files.set(key,bytes);
  }
  files.set(meta,json(layout));
  files.set(sum,manifest(files));
  const updated=new Map(local.files);
  for(const [key,bytes] of files)updated.set(prefix+key,bytes);
  updated.set(sum,manifest(updated));
  return release(updated);
}
function writeTree(folder,files) {
  fs.mkdirSync(folder,{mode:0o700});
  for(const [key,data] of files) {
    const output=path.join(folder,key);
    fs.mkdirSync(path.dirname(output),{recursive:true,mode:0o700});
    fs.writeFileSync(output,data,{flag:'wx',mode:key.endsWith('.sh')?0o755:0o600,flush:true});
  }
}
function installed(home) {
  const local=process.env.LOCALAPPDATA;
  requireThat(local && path.isAbsolute(local) && home && path.isAbsolute(home),'请核对本机 LocalAppData 和 Codex 目录');
  const store=directory(path.resolve(local,'CodexWorkersV2'));
  const catalog=directory(path.join(store,'relay-local-v2'));
  regular(path.join(catalog,'.relay-owned'));
  const source=directory(path.join(catalog,'plugins','relay-workers'));
  const cache=directory(path.resolve(home,'plugins/cache/relay-local-v2/relay-workers',core));
  requireThat(cache!==source,'市场和缓存目录重叠');
  return {store,source,cache};
}
function readPair(paths) {
  const source=plugin(readTree(paths.source));
  const cache=plugin(readTree(paths.cache));
  requireThat(source.info.sha256===cache.info.sha256,'市场副本与缓存不一致，请先核对原备份');
  return source;
}
function saveBackup(paths,before,effective,module) {
  const id='module-backup-'+randomUUID(), root=path.join(paths.store,id);
  fs.mkdirSync(root,{mode:0o700});
  const record={schema:1,id,module,before:before.info.sha256,after:effective.plugin.info.sha256};
  writeTree(path.join(root,'source'),before.files);
  writeTree(path.join(root,'cache'),before.files);
  writeTree(path.join(root,'effective'),effective.files);
  fs.writeFileSync(path.join(root,'record.json'),json(record),{flag:'wx',mode:0o600,flush:true});
  const stored=loadBackup(paths,id);
  requireThat(stored.before.info.sha256===record.before && stored.after.info.sha256===record.after &&
    stored.module===module,'回读备份与更新计划不一致');
  return stored;
}
function loadBackup(paths,id) {
  requireThat(typeof id==='string' && backupId.test(id),'请核对完整的模块备份名');
  const root=directory(path.join(paths.store,id));
  const record=path.join(root,'record.json');
  regular(record);
  const data=JSON.parse(fs.readFileSync(record));
  const before=readPair({source:path.join(root,'source'),cache:path.join(root,'cache')});
  const effective=path.join(root,'effective');
  const after=release(readTree(effective)).plugin;
  requireThat(data.id===id && data.schema===1 && names.includes(data.module) &&
    data.before===before.info.sha256 && data.after===after.info.sha256,'备份校验失败');
  sameLayout(before,after,data.module);
  for(const key of before.files.keys()){
    if(key!==sum&&key!==meta&&!belongs(data.module,key)){
      requireThat(equal(before.files.get(key),after.files.get(key)),'备份涉及其他组件');
    }
  }
  for(const name of names.filter(x=>x!==data.module)){
    requireThat(JSON.stringify(before.info.modules[name])===JSON.stringify(after.info.modules[name]),'备份涉及其他模块版本');
  }
  return {id,module:data.module,before,after,effective};
}
function replace(root,key,expected,next) {
  const file=path.join(root,key);
  const temp=path.join(path.dirname(root),'.module-'+randomUUID()+'.tmp');
  directory(path.dirname(file));
  const mode=regular(file).mode&0o777;
  const fd=fs.openSync(temp,'wx',mode);
  try {
    try {
      fs.writeFileSync(fd,next);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd) }
    regular(file);
    requireThat(equal(fs.readFileSync(file),expected),'运行目录在维护期间发生变化 '+key);
    fs.renameSync(temp,file);
  } finally {
    if(fs.existsSync(temp))fs.unlinkSync(temp);
  }
}
function switchFiles(paths,record,recover=false) {
  const {before,after,id}=record;
  const operations=[];
  for(const root of [paths.source,paths.cache]){
    const actual=readTree(root);
    requireThat(keys(actual)===keys(before.files),'待恢复的运行目录文件集合变化');
    const order=ordered(actual).filter(key=>key!==meta&&key!==sum).concat(meta,sum);
    for(const key of order){
      const current=actual.get(key),old=before.files.get(key),next=after.files.get(key);
      requireThat(equal(current,old)||(recover&&equal(current,next)),'已有其他变更，停止替换 '+key);
      const target=recover?old:next;
      if(!equal(current,target))operations.push({root,key,current,target});
    }
  }
  const done=[];
  try {
    for(const op of operations){
      replace(op.root,op.key,op.current,op.target);
      done.push(op);
    }
    requireThat(readPair(paths).info.sha256===(recover?before:after).info.sha256,'更新后校验未通过');
  } catch (error) {
    let failed=false;
    for(const op of done.reverse()){
      try { replace(op.root,op.key,op.target,op.current) } catch { failed=true }
    }
    if(!recover)try { if(readPair(paths).info.sha256!==before.info.sha256)failed=true } catch { failed=true }
    const hint=failed||recover?'仍需核对并用 Recover 恢复':'已校验回退到操作前的版本';
    throw Error('更新失败，'+hint+'，备份 '+id+'。'+error.message);
  }
}
function main() {
  const {positionals,values}=parseArgs({allowPositionals:true,options:{
    module:{type:'string'},from:{type:'string'},backup:{type:'string'},home:{type:'string'}}});
  const [action]=positionals;
  const {module,from,backup,home}=values;
  const incoming=action==='update'||action==='plan';
  const restore=action==='rollback'||action==='recover';
  requireThat(positionals.length===1 &&
    (incoming||restore||action==='inspect'||action==='check') &&
    (incoming?names.includes(module)&&!!from:!module&&!from) && restore===!!backup,
    'Inspect、Check 无需模块名。Plan 和 Update 需要 Module 与 From。Rollback 和 Recover 仅需要 Backup。');
  const local=release(readTree(base));
  if(action==='inspect')return {action,...local.plugin.info};
  const paths=installed(home);
  let lock;
  try {
    if(action!=='check'&&action!=='plan'){
      const lockFile=path.join(paths.store,'module-maintenance.sqlite');
      if(fs.existsSync(lockFile))regular(lockFile);
      lock=new DatabaseSync(lockFile,{timeout:0});
      try { lock.exec('BEGIN IMMEDIATE') } catch { throw Error('已有模块维护操作，请稍后再试') }
    }
    if(action==='recover'){
      const record=loadBackup(paths,backup);
      switchFiles(paths,record,true);
      return {action,backup,module:record.module,restored:record.before.info};
    }
    const current=readPair(paths);
    if(action==='check')return {action,...current.info,packageMatches:local.plugin.info.sha256===current.info.sha256};
    let candidate,selected=module;
    if(action==='rollback'){
      const original=loadBackup(paths,backup);
      selected=original.module;
      requireThat(JSON.stringify(current.info.modules[selected])===JSON.stringify(original.after.info.modules[selected]),
        '所选模块已变化，请按该模块的更新顺序回退');
      candidate=original.before;
    } else candidate=release(readTree(path.resolve(from))).plugin;
    const effective=compose(local,current,candidate,selected);
    const next=effective.plugin;
    const changed=ordered(next.files).filter(key=>!equal(next.files.get(key),current.files.get(key)));
    const result={action,module:selected,previous:current.info.modules[selected],next:next.info.modules[selected],changed};
    if(action==='plan'||!changed.length)return result;
    const record=saveBackup(paths,current,effective,selected);
    switchFiles(paths,record);
    return {...result,backup:record.id,effective:record.effective,restart:selected==='panel'?'workbench':'restricted-client'};
  } finally {lock?.close()}
}
try { console.log(JSON.stringify(main())) }
catch(error){
  console.error('模块维护失败，'+(error.code||error.message));
  process.exitCode=1;
}
