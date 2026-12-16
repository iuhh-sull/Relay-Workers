import {fail} from '../core/errors.js';
import type {Store} from '../storage/database.js';

export type Memory={
 id:string,version:number,created_at:number,updated_at:number,expires_at:number|null,
 kind:'context'|'session'|'assistant'|'project'|'task'|'handoff'|'archive',
 text:string,tags:string[],source:'local',source_note?:string,evidence?:string,file?:string,
 assistant_id?:string,project_id?:string,job_id?:string,verified_at:number|null,
 pinned:boolean,disabled:boolean,sharing:'private',confidence:'unverified'|'confirmed'|'evidence',
 basis?:'instruction'|'decision'|'summary'|'fact',fact_id?:string,topic?:string
};
export function decodeMemory(s:Store,scope:string,row:Record<string,unknown>){
 const item=s.vault.open<Memory>('memory:'+scope+':'+row.id+':'+row.version,row.body);
 const owner=s.vault.digest(JSON.stringify([item.assistant_id,item.project_id,item.job_id]));
 if(item.id!==row.id||item.version!==row.version||item.updated_at!==row.updated||
   item.expires_at!==row.expires||Number(item.disabled)!==row.disabled||Number(item.pinned)!==row.pinned||
   ((item.assistant_id||item.project_id||item.job_id)&&owner!==scope))
  fail('记忆索引与正文不一致');
 return item;
}

export function protectedMemory(s:Store,item:Memory){
 if(item.pinned||(!item.assistant_id&&!item.project_id&&!item.job_id))return true;
 if(!item.job_id)return ['context','session','task'].includes(item.kind);
 return !s.db.prepare(`SELECT 1 FROM tasks t WHERE t.id=? AND t.phase IN ('completed','closed','cancelled','failed')
  AND NOT EXISTS(SELECT 1 FROM leases WHERE job=t.id)
  AND NOT EXISTS(SELECT 1 FROM messages WHERE job=t.id)
  AND NOT EXISTS(SELECT 1 FROM deliveries WHERE job=t.id AND state IN ('claimed','uncertain'))`).get(item.job_id);
}

export const normalize=(text:string)=>text.normalize('NFKC').toLowerCase();
function grams(text:string){
 const chars=Array.from(normalize(text)),out=new Set<string>();
 for(let index=1;index<chars.length;index++)out.add(chars[index-1]+chars[index]);
 return out;
}
// Keyed search terms avoid a plaintext copy in the index or WAL. Verify candidates after decryption.
export function terms(s:Store,text:string,tags:string[],file?:string){
 const tokens=[...grams(text)].map(t=>'text:'+t);
 for(const tag of tags)tokens.push('tag:'+normalize(tag));
 if(file)tokens.push('file:'+file);
 return tokens.map(t=>s.vault.digest('memory:'+t));
}
