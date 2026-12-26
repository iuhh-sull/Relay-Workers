import {MiB} from '../../shared/project-capacity.js';
import {fail} from '../core/errors.js';
import type {Files} from '../permissions/bundle.js';
import {reviewItems} from '../permissions/copy-report.js';
import {contentHash,smallContent} from '../permissions/file-content.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {maskedCandidates} from './copy-review.js';
import {hasProtectedMarker} from '../permissions/protected-copy.js';
import type {Workspace} from '../permissions/workspaces.js';
import {store,type Store} from '../storage/database.js';

type Saved={binding:string,delegate?:boolean,entries:[string,string][]};

// Only a complete, dynamic directory scan verifies the saved rule digest.
// One sealed record per bundle, with no clear-text paths or file contents.
function decisions(s:Store,w:Workspace){
 if(!w.rules_sha256||w.file_scope||w.lock_manifest||w.pins)return;
 const key='workspace:masked:'+s.vault.digest(w.bundle);
 const binding=s.vault.digest(JSON.stringify(['masked-review:1',w.bundle,w.folder,w.identity,w.version,
  w.provider,w.destination,w.assistant_id,w.rules_sha256,w.include,w.ignore,w.mode,w.access]));
 const saved=getLocal<Saved>(s,key);
 return {key,binding,delegate:saved?.binding===binding&&saved.delegate===true,entries:new Map(saved?.binding===binding?saved.entries:[])};
}

// This grant can only be issued by the local workspace editor, never by
// worker_run. The calling host can request masking but cannot obtain original
// bytes, inspect review lines, forge an approval, or override a failed mask.
export function grantMaskedReview(s:Store,w:Workspace){
 const grants=decisions(s,w);
 if(!grants)fail('主端代脱敏仅支持未锁定的动态目录');
 setLocal(s,grants.key,{binding:grants.binding,delegate:true,entries:[...grants.entries]});
}
export function canDelegateMask(w:Workspace){return decisions(store(),w)?.delegate===true}

// Called by the local confirmation transaction, after reviewCopy has verified
// its proof and replaced precisely the files selected for protection.
export function rememberMasked(s:Store,w:Workspace,files:Files,names:string[]){
 if(!names.length)return;
 const grants=decisions(s,w);
 if(!grants)fail('请在完整的动态目录授权内记住脱敏选择');
 for(const name of names){
  const data=files.get(name);
  if(!data||data.length>MiB||!hasProtectedMarker(smallContent(data)))fail('未找到已核对的脱敏副本');
  grants.entries.set(name,contentHash(data));
 }
 setLocal(s,grants.key,{binding:grants.binding,delegate:grants.delegate,entries:[...grants.entries]});
}

export function applyRemembered(w:Workspace,files:Files,requestMask=false):Set<string>{
 const handled=new Set<string>(),hits=reviewItems(files);
 if(!hits.length)return handled;
 const s=store(),grants=decisions(s,w);
 if(!grants||!grants.entries.size&&!(requestMask&&grants.delegate))return handled;
 const delegated=requestMask&&grants.delegate;
 for(const [file,masked] of maskedCandidates(w,files)){
  if(!delegated&&contentHash(masked)!==grants.entries.get(file))continue;
  files.set(file,masked);
  handled.add(file);
 }
 // Replacing a map entry does not change the separate review list. Keep all
 // unresolved hits (including those beyond the capped public report) in order.
 let pending=0;
 for(const hit of hits)if(!handled.has(hit.file))hits[pending++]=hit;
 hits.length=pending;
 return handled;
}
