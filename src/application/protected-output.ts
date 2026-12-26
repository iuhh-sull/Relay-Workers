import {MiB} from '../../shared/project-capacity.js';
import {fail} from '../core/errors.js';
import {hasProtectedMarker,maskProtected,restoreProtected} from '../permissions/protected-copy.js';
import type {projectOutput} from '../permissions/project-output.js';
import type {Files} from '../permissions/bundle.js';
import {contentHash,smallContent} from '../permissions/file-content.js';
import type {Workspace} from '../permissions/workspaces.js';
import {protectedDigest} from './copy-review.js';

// Collection, three-way preview and undo must see the same projected bytes.
// Resolve secrets afresh at the final host boundary. Never put them in the
// comparison result, a journal entry, or a worker-visible file.
export function protectedOutput(raw:ReturnType<typeof projectOutput>,base:Files|undefined,w:Workspace,undo=false){
 const digest=protectedDigest(w);
 const marked=new Map<string,boolean>();
 function protectedFile(file:string){
  if(!marked.has(file)){
   const entry=base?.get(file);
   marked.set(file,!!entry&&entry.length<=MiB&&hasProtectedMarker(smallContent(entry)));
  }
  return marked.get(file)!;
 }
 function local(file:string,expected?:string|null,info=raw.inspect(file)){
  if(!info.hash||!info.stamp||info.stamp.size>MiB)fail('脱敏原件已变化，请在本机核对');
  const host=raw.beforeWrite(file,info.hash);
  const view=host&&maskProtected(file,host,digest);
  if(!view||!host)fail('脱敏原件无法核对，未写回');
  const hash=contentHash(view);
  if(expected!==undefined&&hash!==expected)fail('脱敏原件已变化，请在本机核对');
  return {info,host,view,hash};
 }
 function validate(file:string,data:Buffer,expected:string|null){
  if(!protectedFile(file)){
   if(hasProtectedMarker(data))fail('成果包含脱敏标记，未写回');
   return {bytes:data,hash:expected};
  }
  const {info,host}=local(file,expected);
  const bytes=restoreProtected(file,host,data,digest);
  if(!bytes)fail('受保护行或其上下文无法核对，未写回');
  return {bytes,hash:info.hash};
 }
 return {...raw,
  inspect(file:string){
   if(!protectedFile(file))return raw.inspect(file);
   const info=raw.inspect(file);
   // A removed original can be left absent by an explicit undo decision.
   // No other inspection or write can treat it as an unprotected new file.
   if(info.hash===null){
    if(undo)return info;
    fail('脱敏原件已变化，请在本机核对');
   }
   return {...info,hash:local(file,undefined,info).hash};
  },
  beforeWrite(file:string,expected:string|null){
   return protectedFile(file)?Buffer.from(local(file,expected).view):raw.beforeWrite(file,expected);
  },
  preflight(file:string,data:Buffer,expected:string|null){validate(file,data,expected)},
  write(file:string,data:Buffer,expected:string|null,createMode?:number){
   const {bytes,hash}=validate(file,data,expected);
   raw.write(file,bytes,hash,createMode);
  },
  preflightRemoval(file:string){
   if(protectedFile(file))fail('受保护的原件不能删除');
  },
  removeAddition(file:string,expected:string){
   if(protectedFile(file))fail('受保护的原件不能删除');
   raw.removeAddition(file,expected);
  }
 };
}
