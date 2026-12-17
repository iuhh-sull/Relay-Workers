import path from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {rehearsal} from '../core/variant.js';
import {checkedFolder,initial,readLocation} from './location.js';
import {fail} from '../core/errors.js';
import {firstStorage} from './first-storage.js';
export const root=path.dirname(fileURLToPath(import.meta.url));
const local=process.env.LOCALAPPDATA || (process.env.USERPROFILE
 ?path.join(process.env.USERPROFILE,'AppData','Local')
 :process.env.XDG_STATE_HOME||path.join(homedir(),'.local','state'));
export const state=path.resolve(local,rehearsal?'CodexWorkersV2-Demo':'CodexWorkersV2');

// The control directory stays fixed for the desk rendezvous, the installed
// market, local profiles, client grants and the user-bound encryption key.
// Resolve the active disk at the entry point so a missing disk or broken
// pointer can be reported through the normal CLI or MCP error channel.
let current=initial,first=true;
export let dataRoot=state;
const listeners=new Set<()=>void>();
export function onLocationChange(fn:()=>void){listeners.add(fn)}
export const storageSettings=()=>current;
export function refreshLocation(){
 if(rehearsal)return false;
 let next=readLocation(state);
 if(first&&process.platform==='win32'&&next===initial)next=firstStorage(state);
 first=false;
 const folder=checkedFolder(state,next);
 if(current.revision===next.revision&&current.marker===next.marker&&current.fallback===next.fallback&&dataRoot===folder&&current.distro===next.distro)return false;
 current=next;
 dataRoot=folder;
 for(const update of listeners)update();
 return true;
}
export function requireCurrentLocation(){
 if(rehearsal)return;
 const next=readLocation(state);
 if(current.revision!==next.revision||current.marker!==next.marker||current.folder!==next.folder)
  fail('保存位置已变化，请刷新后重新核对');
 checkedFolder(state,next);
}
