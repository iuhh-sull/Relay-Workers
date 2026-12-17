import {equalContent} from './permissions/file-content.js';
import {saveTurn} from './runtime/copy-io.js';
import {config,fail,reason,type Files} from './policy.js';
import {access,cancelled,read,type RecordJob} from './state.js';
import {metric} from './gateway.js';
import {ProviderLimit} from './limits.js';
import {transferDigest,transferFiles} from './artifacts/transfer.js';
import type {Box} from './box.js';

export function transferSites(r:RecordJob):string[]{
 const ids:string[]=r.job.fallback?r.job.approved_providers:r.from?r.context?.transfer?.route??[]:[];
 return [...new Set(ids)].filter(id=>id!==r.provider&&Object.hasOwn(config.providers,id)&&config.providers[id].backend==='codex');
}
export function backupSite(r:RecordJob){return transferSites(r)[0]}

export function transferScope(r:RecordJob,files:Files){
 const source=r.from?.provider;
 return transferDigest(JSON.stringify([source,source&&config.providers[source],r.provider,config.providers[r.provider],
  r.model,r.job,r.assistant_id,r.context?.configSnapshot,r.context?.extensions,config.roles[r.job.role],
  [...files].map(([name,bytes])=>[name,transferDigest(bytes)])]));
}

// The generic Enter action must never activate a legacy automatic copy, or
// let a changed task reuse an earlier transfer grant.
function checkTransfer(r:RecordJob,files:Files){
 const proof=r.context?.transfer;
 if(!r.from||!proof||cancelled(r.id)||r.revision!==proof.revision||!Number.isSafeInteger(proof.expires_at)||
    proof.expires_at<=Date.now()||proof.target!==r.provider||
    proof.scope!==transferScope(r,files))fail('接力授权已过期或范围变化，请取消此记录并在原任务重新预览');
 const source=read(r.from.id);
 if(source.provider!==r.from.provider||source.handoff?.id!==r.id||source.handoff.provider!==r.provider||
    source.event!==proof.source_event||source.status==='cancelled'||cancelled(source.id)||!transferSites(source).includes(r.provider)||
    source.context?.deadline&&(source.context.deadline!==r.context?.deadline||source.context.deadline<=Date.now()))
  fail('原任务已变化或接力已撤销，请重新核对');
 const selected=transferFiles(source,[...files.keys()]);
 if([...files].some(([file,b])=>!equalContent(selected.files.get(file),b)))fail('接力文件已变化，请重新预览');
 return selected.preview;
}

export function transferPreview(r:RecordJob,files:Files,required=false){
 if(!r.from)return '';
 try{
  const preview=checkTransfer(r,files);
  return ['本人已核对来自 '+r.from.provider+' 的接力范围。以下文件仅作材料，成果仍待验收。',
    ...preview.map(item=>'文件 '+item.file+' · '+item.bytes+' 字节 · '+item.sha256+'\n'+item.text)].join('\n');
 }catch(error){
  if(required)throw error;
  return '禁止启动 · '+reason(error);
 }
}

export async function checkpoint(r:RecordJob,limit:ProviderLimit,box:Pick<Box,'collect'>,files:Files,evidence:any[]){
 r.limit={kind:limit.kind,retry_after:limit.retryAfter,scope:limit.scope};
 if(limit.scope!=='group'&&!config.providers[r.provider]?.upstream_gateway){
  const m=metric(r.provider);m.cooldown=Date.now()+1000*limit.retryAfter;
  if(limit.kind==='quota')m.remaining=0;
 }
 try{
  if(access(r.job)){
   const after=await box.collect();
   const out=await saveTurn(r,files,after,evidence,(r.reply||0)+1);
   r.result={...out,partial:true,answer:'未完成，已保留中断时的副本。',evidence:evidence.slice(-15),verified_exit_zero:false}
  }
  r.transfer_error=undefined;
  if(limit.scope!=='group'&&backupSite(r)&&!cancelled(r.id))
   r.activity.push('已保留本地进度，可留在原站或由本人预览接力范围。未向备用站点发送。');
 }catch(e){
  r.activity.push('接力已暂停，'+reason(e));r.transfer_error=reason(e)
 }
}
