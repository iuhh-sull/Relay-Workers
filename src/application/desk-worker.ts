import {renderFile} from './render.js';
import {prepareRun} from './run.js';
import {collectResult} from './collection.js';
import {trackCopy} from '../permissions/copy-progress.js';
import {sendWorkspaceLayer,refreshForMessage} from '../runtime/workspace-sync.js';
import {isMarkedAsUntransferable,parentPort,workerData} from 'node:worker_threads';
import {dataRoot,refreshLocation,storageSettings} from '../config/paths.js';
import {syncRegisteredSites} from '../config/registered.js';
import {reason,fail} from '../core/errors.js';
import {read,snapshot} from '../state.js';
import {save} from '../task-policy.js';
import {dispatch} from '../orchestration/scheduler.js';
import {applyChanges,changedFiles,sendBlocks} from '../runtime/copy-io.js';
import {writeProgress} from '../runtime/progress.js';
import type {DeskWork,Pipe,VerifiedDelta} from '../runtime/desk-io.js';
import {deskAction} from './workbench.js';
import {submitDesk} from './submissions.js';
import {bindDraftBundle} from './draft-bundle.js';
import {checkRebuildFiles} from './rebuild.js';
import {recoveryFile,recoveryArchive} from './recovery-files.js';
import {exportedArtifact,exportedArchive,exportedPatch,followupCopy} from '../artifacts/review.js';

// Only disk-bound routes without in-memory lease or PTY ownership belong
// here. The HTTP handler selects the operation, never the request body.
export function diskAction(q:Record<string,any>){
 if(q.action==='local_collection')return ['collect','inspect','resolve'].includes(q.op);
 if(q.action==='local_workspace')return ['preview','save','use'].includes(q.op);
 return ['local_project_board','local_workspace_sync','local_reopen','local_task_scope','local_recovery_files','local_rebuild_preview','local_acceptance',
  'local_compare','local_next_stage','local_peer_review','local_transfer','worker_review','worker_verify'].includes(q.action);
}
export function download(route:string,q:any){
 if(route==='renderFile')return renderFile(q);
 if(route==='recovery-file')return recoveryFile(q);
 if(route==='recovery-zip')return recoveryArchive(q);
 const r=read(q.id);
 if(route==='artifact')return exportedArtifact(r,q);
 if(route==='changes-patch')return exportedPatch(r,q);
 if(route==='changes-zip')return exportedArchive(r,q);
 return fail('不支持的下载请求');
}
async function perform(work:DeskWork,pipe:Pipe){
 const entered=work.op==='collect'&&work.timed?Math.floor(performance.now()):0;
 syncRegisteredSites();
 switch(work.op){
  case 'run':return prepareRun(work.q);
  case 'collect':{
   if(!work.timed)return collectResult(work.q);
   const started=Math.floor(performance.now());
   const result=collectResult(work.q);
   // Monotonic process-relative stamps stay inside the worker boundary.
   return {result,dispatched:work.dispatched??entered,entered,started,finished:Math.floor(performance.now())};
  }
  case 'schedule':return dispatch();
  case 'sync-authorized':return refreshForMessage(work.id,work.revision,work.mid);
  case 'sync':return sendWorkspaceLayer(work.id,work.layer,work.checkpoint,pipe,work.delta,undefined,work.ranges,work.sparse);
  case 'action':
   if(!diskAction(work.q))fail('不支持的后台文件操作');
   return deskAction(work.q);
  case 'bind':case 'new':{
   const bytes=work.content?.map(b=>Buffer.from(b.buffer,b.byteOffset,b.byteLength));
   return work.op==='new'?submitDesk(work.q,bytes):bindDraftBundle(work.q,bytes);
  }
  case 'download':return download(work.route,work.q);
  case 'rebuild':return checkRebuildFiles(work.q);
  case 'checkpoint':return writeProgress(work.id,work.slot,work.changes,work.evidence);
  case 'verify':case 'stage':case 'save':{
   const {ref}=work;
   const r=read(ref.id);
   if(r.staged!==ref.staged||r.revision!==ref.revision||r.status==='cancelled')fail('副本授权已变化');
   if(work.op==='verify'&&r.event!==work.event)fail('任务版本冲突，请刷新');
   const base=snapshot(r);
   if(work.op==='verify'){
    const files=followupCopy(r,base);
    return {...changedFiles(base,files),report:files.copy_report} satisfies VerifiedDelta;
   }
   const files=applyChanges(base,work.delta);
   if(work.op==='stage')return sendBlocks(files,work.checkpoint,pipe);
   return save(r.id,base,files,r.job,work.evidence,work.turn);
  }
 }
}

export function serveDeskIO(){
 const port=parentPort;
 if(!port||workerData?.relayDeskIO!==1)fail('后台文件服务未就绪');
 let ack:((msg:any)=>void)|undefined;
 const pipe:Pipe=part=>new Promise((resolve,reject)=>{
  ack=msg=>{
   ack=undefined;
   if(msg.ok)resolve(msg.result);
   else reject(new Error('副本传输中断'));
  };
  port.postMessage({part});
 });
 port.on('message',async msg=>{
  if(ack)return ack(msg);
  const {folder,revision,work}=msg;
  try{
   refreshLocation();
   if(folder!==dataRoot||revision!==storageSettings().revision)fail('保存位置已变化，请刷新后重新核对');
   const result=await trackCopy(progress=>port.postMessage({progress}),()=>perform(work,pipe));
   const data:Uint8Array[]=work.op==='download'?[result?.data]:work.op==='verify'?
    (result as VerifiedDelta).items.flatMap(([,b])=>b?[b]:[]):[];
   // A pool-backed Node Buffer may share unrelated bytes. Only transfer
   // a complete private backing store for these bounded downloads.
   const transfer=data.flatMap(b=>b&&b.byteOffset===0&&b.byteLength===b.buffer.byteLength&&
    b.buffer instanceof ArrayBuffer&&!isMarkedAsUntransferable(b.buffer)?[b.buffer]:[]);
   port.postMessage({ok:true,result},transfer);
  }catch(error){port.postMessage({ok:false,error:reason(error)})}
 });
}
