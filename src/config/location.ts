import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {fail} from '../core/errors.js';

export const distroName=z.string().trim().regex(/^(?:[a-zA-Z0-9][a-zA-Z0-9._ -]{0,126})?$/);
export const locationSchema=z.strictObject({
 schema:z.literal(1),revision:z.int().nonnegative(),folder:z.string().max(2048),
 distro:distroName,marker:z.uuid().optional(),fallback:z.enum(['unavailable','occupied','space']).optional()
});
export type Location=z.infer<typeof locationSchema>;
export const initial:Location={schema:1,revision:0,folder:'',distro:''};
export const movedFile='.relay-storage-moved';
export const markerFile='.relay-workers-data';
export const locationFile=(control:string)=>path.join(control,'storage.json');
export const noDisk='任务数据盘不可用或目录标记不匹配，请接回原盘并核对保存位置。未切回默认盘';
export function localPath(value:string,platform=process.platform){
 if(!value||value!==value.trim()||/[\x00-\x1f]/.test(value))return false;
 if(platform==='win32'){
  if(!/^[a-z]:[\\/]/i.test(value)||/[<>:"|?*]/.test(value.slice(2)))return false;
  return !value.slice(3).split(/[\\/]/).some(p=>/[. ]$/.test(p)||/^(?:aux|nul|prn|con|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p));
 }
 return path.isAbsolute(value)&&!value.startsWith('//')&&!value.split('/').some(p=>p==='.'||p==='..');
}
export function plain(pathname:string,folder=false){
 const st=fs.lstatSync(pathname);
 if((folder?!st.isDirectory():!st.isFile()||st.nlink!==1)||path.relative(fs.realpathSync.native(pathname),pathname)!=='')
  fail('保存位置必须是本机普通目录，不能经过链接或目录联接');
 return st;
}
export function readLocation(control:string):Location{
 const file=locationFile(control);
 try{
  const moved=fs.lstatSync(path.join(control,movedFile),{throwIfNoEntry:false});
  if(!fs.lstatSync(file,{throwIfNoEntry:false})){
   if(moved)throw Error();
   return initial;
  }
  if(plain(file).size>16384)throw Error();
  const result=locationSchema.parse(JSON.parse(fs.readFileSync(file,'utf8')));
  if(moved&&!result.folder)throw Error();
  if(result.folder?(!result.marker||!localPath(result.folder)||path.resolve(result.folder)!==result.folder):!!result.marker)throw Error();
  return result;
 }catch{fail('本机保存位置设置损坏或无法读取，请核对 storage.json，未创建替代数据库')}
}
export function checkedFolder(control:string,settings:Location){
 if(!settings.folder)return control;
 try{
  const folder=settings.folder,tag=path.join(folder,markerFile);
  plain(folder,true);
  if(plain(tag).size===36&&fs.readFileSync(tag,'utf8')===settings.marker&&
    plain(path.join(folder,'relay.sqlite')).size>0)return folder;
 }catch{/* Do not open an empty database when the volume is disconnected. */}
 return fail(noDisk);
}
export const space=(folder:string)=>{
 const stat=fs.statfsSync(folder,{bigint:true});
 return {free_bytes:Number(stat.bavail*stat.bsize),total_bytes:Number(stat.blocks*stat.bsize)};
};
