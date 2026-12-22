import {createHash,randomUUID} from 'node:crypto';
import {backup,DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {z} from 'zod';
import {fail,WorkerError} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {state,dataRoot,root,requireCurrentLocation,refreshLocation,storageSettings} from '../config/paths.js';
import {checkedFolder,distroName,localPath,locationFile,markerFile,movedFile,plain,space,type Location} from '../config/location.js';
import {powerShell} from '../config/windows.js';
import {atomicFile,keyFingerprint} from '../storage/crypto.js';
import {store} from '../storage/database.js';
import {running} from '../orchestration/leases.js';
import {monitor} from '../diagnostics/monitor.js';
import {storageChanging} from '../runtime/desk-io.js';

const databases=['relay.sqlite','gateway-v2.sqlite','connection-monitor.sqlite'];
const directories=['jobs','inbox','reviewed','assets-v1'];
const selection={
 expected_version:z.int().nonnegative(),folder:z.string().min(1).max(2048),distro:distroName
};
const command=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get')}),z.strictObject({op:z.literal('pick')}),
 z.strictObject({op:z.literal('preview'),...selection}),
 z.strictObject({op:z.literal('apply'),...selection,preview:z.uuid()})
]);
let pending:{token:string,selection:string,expires:number}|undefined;
let migrating=false;
export const migrationActive=()=>migrating||storageChanging();
const exists=(file:string)=>!!fs.lstatSync(file,{throwIfNoEntry:false});
const inside=(parent:string,child:string)=>{
 const rel=path.relative(parent,child);
 return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
};
function location(value:string){
 if(!localPath(value))fail('请填写本机绝对路径，例如 D:\\RelayWorkersData');
 const target=path.resolve(value);
 if(!path.relative(target,dataRoot))return {target:dataRoot,parent:dataRoot,move:false};
 if([state,dataRoot,root,path.join(path.dirname(state),'CodexWorkers')].some(d=>inside(d,target)||inside(target,d)))
  fail('请选择与原数据目录、安装目录互相独立的新目录');
 let parent=target;
 while(!exists(parent)){
  const next=path.dirname(parent);
  if(next===parent)fail('目标磁盘不可用，请检查盘符');
  parent=next;
 }
 plain(parent,true);
 if(parent===target&&fs.readdirSync(target).length)fail('目标目录已有文件，请指定一个空目录或新目录，原内容未更改');
 fs.accessSync(parent,fs.constants.W_OK);
 return {target,parent,move:true};
}
function inventory(){
 const files:string[]=[],folders:string[]=[];
 let bytes=0;
 const visit=(name:string)=>{
  const source=path.join(dataRoot,name);
  const info=fs.lstatSync(source);
  if(info.isDirectory()){
   plain(source,true);folders.push(name);
   for(const child of fs.readdirSync(source).sort())visit(path.join(name,child));
  }else{
   bytes+=plain(source).size;files.push(name);
   if(/^jobs[\\/][a-f\d-]{36}[\\/]waiting\.pid$/.test(name)&&info.size<64&&running(Number(fs.readFileSync(source,'ascii'))))
    fail('有独立终端等待确认，请先正常关闭该终端');
  }
 };
 for(const name of directories)if(exists(path.join(dataRoot,name)))visit(name);
 const dbs=databases.filter(name=>exists(path.join(dataRoot,name)));
 for(const name of dbs)for(const suffix of ['','-wal','-shm']){
  const file=path.join(dataRoot,name+suffix);
  if(exists(file))bytes+=plain(file).size;
 }
 return {files,folders,bytes,dbs};
}
function idle(db:DatabaseSync){
 if(db.prepare('SELECT pid FROM leases').all().some(row=>running(Number(row.pid)))||
    db.prepare("SELECT 1 FROM deliveries WHERE state='claimed' LIMIT 1").get())
  fail('仍有助手运行或消息正在交付，请先正常结束或休眠，再切换保存位置');
 const s=store();
 for(const row of db.prepare("SELECT key,value FROM meta WHERE key GLOB 'scheduler:probe:*'").all()){
  if(running(s.vault.open<{pid:number}>(String(row.key),row.value).pid))fail('站点检查仍在进行，请稍后再试');
 }
}
async function hash(file:string){
 const h=createHash('sha256');
 for await(const bytes of fs.createReadStream(file))h.update(bytes);
 return h.digest('hex');
}
async function cloneDatabase(source:string,destination:string){
 const reader=new DatabaseSync(source,{readOnly:true,timeout:5000});
 try{
  // The backup API preserves implicit rowids (SSE cursors, FIFO, memory paging)
  // and includes committed WAL pages without copying a live WAL or SHM file.
  await backup(reader,destination,{rate:512});
  const copy=new DatabaseSync(destination,{readOnly:true});
  try{
   if(copy.prepare('PRAGMA quick_check').get()?.quick_check!=='ok'||
    copy.prepare('PRAGMA page_count').get()?.page_count!==reader.prepare('PRAGMA page_count').get()?.page_count)
    fail('目标数据库校验失败，仍使用原目录');
   if(path.basename(source)==='relay.sqlite'&&copy.prepare("SELECT value FROM meta WHERE key='key'").get()?.value!==store().vault.digest('relay-v2'))
    fail('目标任务库无法核对，仍使用原目录');
  }finally{copy.close()}
 }finally{reader.close()}
}
function ensureSpace(bytes:number,parent:string){
 const disk=space(parent);
 if(disk.free_bytes<bytes+64*1024*1024)fail('目标磁盘空间不足，除数据外至少需保留 64 MiB');
 return disk;
}
async function moveTo(next:Location,move:boolean){
 const locks:DatabaseSync[]=[];
 const db=store().db;
 const before=keyFingerprint(state);
 migrating=true;
 try{
  db.exec('BEGIN IMMEDIATE');locks.push(db);
  requireCurrentLocation();
  idle(db);
  if(move){
   monitor.stop();
   const {folder,marker}=next;
   const {parent}=location(folder);
   const {dbs,files,folders,bytes}=inventory();
   ensureSpace(bytes,parent);
   for(const name of dbs.slice(1)){
    const lock=new DatabaseSync(path.join(dataRoot,name),{timeout:5000});
    locks.push(lock);lock.exec('BEGIN IMMEDIATE');
   }
   fs.mkdirSync(folder,{recursive:true,mode:0o700});
   plain(folder,true);
   if(fs.readdirSync(folder).length)fail('目标目录已变化，请重新核对');
   fs.writeFileSync(path.join(folder,markerFile),marker!,{flag:'wx',mode:0o600,flush:true});
   for(const dir of folders)fs.mkdirSync(path.join(folder,dir),{mode:0o700});
   for(const name of ['jobs','inbox'])if(!folders.includes(name))fs.mkdirSync(path.join(folder,name),{mode:0o700});
   for(const name of files){
    const a=path.join(dataRoot,name),b=path.join(folder,name);
    plain(a);
    await fs.promises.copyFile(a,b,fs.constants.COPYFILE_EXCL|fs.constants.COPYFILE_FICLONE);
    plain(b);
    if(await hash(a)!==await hash(b))fail('文件内容校验失败，未切换保存位置');
   }
   for(const name of dbs)await cloneDatabase(path.join(dataRoot,name),path.join(folder,name));
   const latest=inventory();
   if(JSON.stringify(latest.files)!==JSON.stringify(files)||JSON.stringify(latest.dbs)!==JSON.stringify(dbs))
    fail('迁移期间原文件清单发生变化，请暂停写入后重试');
   checkedFolder(state,next);
  }
  requireCurrentLocation();
  if(before!==keyFingerprint(state))fail('本机数据密钥变化，未切换保存位置');
  // Preserve the previous files, but never mistake that frozen snapshot
  // for the active store if storage.json is later lost.
  const marker=path.join(state,movedFile),first=move&&!exists(marker);
  if(first)fs.writeFileSync(marker,'storage.json\n',{mode:0o600,flag:'wx',flush:true});
  try{atomicFile(locationFile(state),JSON.stringify(next))}
  catch(e){if(first)fs.unlinkSync(marker);throw e}
 }finally{
  try{
   for(const lock of locks.reverse()){
    try{if(lock.isTransaction)lock.exec('ROLLBACK')}finally{if(lock!==db)lock.close()}
   }
   refreshLocation();
  }finally{
   migrating=false;
   if(move)monitor.start();
  }
 }
}
const run=promisify(execFile);
async function distributions(){
 if(process.platform!=='win32')return [];
 try{
  const {stdout}=await run(path.win32.join(process.env.SystemRoot!,'System32','wsl.exe'),['--list','--quiet'],
   {encoding:'buffer',timeout:5000,windowsHide:true,maxBuffer:32768});
  const raw=stdout.toString(stdout.includes(0)?'utf16le':'utf8');
  return raw.replace(/^\uFEFF/,'').split(/\r?\n/).map(s=>s.trim()).filter(n=>n&&distroName.safeParse(n).success);
 }catch{return []}
}
export async function pickFolder(storage=true){
 if(process.platform!=='win32')fail('请直接填写本机目录');
 const script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog=[Windows.Forms.FolderBrowserDialog]::new()
$dialog.Description='Relay Workers'
try { if($dialog.ShowDialog() -eq 'OK'){[Console]::Write($dialog.SelectedPath)} } finally { $dialog.Dispose() }`;
 const {stdout}=await run(powerShell(),['-NoProfile','-STA','-NonInteractive','-Command',script],
  {encoding:'utf8',windowsHide:true,timeout:180000,maxBuffer:16384});
 return {folder:stdout&&storage?path.join(stdout,'RelayWorkersData'):stdout};
}
export async function storageAction(input:unknown,live=false){
 if(rehearsal)fail('演练不切换正式保存位置');
 if(migrating)fail('正在复制任务数据，请等待完成');
 const q=command.parse(input);
 if(q.op==='pick')return pickFolder();
 refreshLocation();
 const current=storageSettings();
 if(q.op==='get')return {
  folder:dataRoot,control:state,fallback:current.fallback,version:current.revision,distro:current.distro,
  effective_distro:process.env.RELAY_WSL_DISTRO?.trim()||current.distro,
  overridden:!!process.env.RELAY_WSL_DISTRO?.trim(),windows:process.platform==='win32',
  ...space(dataRoot),distros:await distributions(),runtime:root
 };
 if(q.expected_version!==current.revision)fail('保存位置已变更，请重新打开设置');
 if(live)fail('工作台仍有活动终端，请先结束或休眠');
 const {target,move,parent}=location(q.folder);
 const next:Location={schema:1,revision:current.revision+1,folder:move?target:current.folder,
  marker:move?randomUUID():current.marker,distro:q.distro,fallback:move?undefined:current.fallback};
 const key=JSON.stringify([target,current.revision,q.distro]);
 if(q.op==='preview'){
  idle(store().db);
  const info=move?inventory():undefined;
  const disk=move?ensureSpace(info!.bytes,parent):space(parent);
  pending={token:randomUUID(),selection:key,expires:Date.now()+10*60_000};
  return {preview:pending.token,folder:target,previous:dataRoot,distro:q.distro,move,
   files:info?info.files.length+info.dbs.length:0,bytes:info?.bytes??0,...disk};
 }
 if(!pending||pending.expires<Date.now()||q.preview!==pending.token||pending.selection!==key)
  fail('预览已失效，请重新核对保存位置');
 pending=undefined;
 try{await moveTo(next,move)}
 catch(e){
  if(e instanceof WorkerError)throw e;
  fail('保存位置切换未完成，请检查磁盘、权限和占用。原数据已保留，请重新打开设置核对生效目录');
 }
 return {ok:true,folder:dataRoot,version:next.revision,move};
}
