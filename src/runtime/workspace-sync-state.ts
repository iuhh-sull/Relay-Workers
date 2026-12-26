import {workspaceLayer,type WorkspaceLayer,type RecordJob} from '../state.js';
import {fail} from '../task-policy.js';
import {getLocal} from '../permissions/live-tools.js';
import type {Store} from '../storage/database.js';

type SyncState={operation:string,state:string,layer?:WorkspaceLayer,verify_only?:string[],unverified?:string[],inflight?:string};

// Layers already exclude failed and omitted writes. Only these paths can
// supersede an older sealed delta when restoring the current copy.
export function syncedSince(r:RecordJob,inputLayers:number){
 const layers:WorkspaceLayer[]=r.context?.workspaceLayers??[];
 if(!Number.isSafeInteger(inputLayers)||inputLayers<0||inputLayers>layers.length)
  fail('工作区同步版本与保存的副本不一致');
 const names=new Set<string>();
 for(const layer of layers.slice(inputLayers))
  for(const name of workspaceLayer(r.id,layer,{lazy:true}).keys())names.add(name);
 return names;
}

// A dead owner may have received acknowledgements without publishing a
// baseline. Include every attempted final block, not just the last one.
// Only reconstruct this prefix for collection or orphan recovery.
export function unpublishedSyncFiles(s:Store,id:string,item?:SyncState){
 const names=new Set(item?.unverified);
 if(item?.inflight)names.add(item.inflight);
 if(item?.state==='applying'&&item.layer){
  const cursor=getLocal<{operation:string,unsent?:number}>(s,'workspace:sync:'+id+':cursor');
  const files=workspaceLayer(id,item.layer,{lazy:true});
  const unsent=cursor?.operation===item.operation?cursor.unsent:undefined;
  let attempts=files.size;
  if(unsent!==undefined&&Number.isSafeInteger(unsent)&&unsent>=0&&unsent<=files.size)attempts-=unsent;
  // Digest checks advance the cursor without writing. Preserve any
  // older uncertainty for those names until a baseline is published.
  const probes=new Set(item.verify_only);
  for(const file of files.keys()){
   if(attempts--<=0)break;
   if(!probes.has(file))names.add(file);
  }
 }
 return [...names];
}
