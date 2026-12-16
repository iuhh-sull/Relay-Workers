import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {fail} from '../core/errors.js';
import {dataRoot} from '../config/paths.js';
import {once,store,transaction,type Store} from '../storage/database.js';
import {decodeMemory,protectedMemory} from './records.js';

const stamp=z.int().nonnegative();
const owner=z.string().trim().min(1).max(128);
const selector=z.strictObject({
 assistant_id:owner.optional(),project_id:owner.optional(),
 since:stamp.optional(),until:stamp.optional(),
 mode:z.enum(['expired','history']).default('expired')
});
type Filter=z.infer<typeof selector>;
const preview=selector.extend({op:z.literal('preview')});
const confirm=selector.extend({
 op:z.literal('confirm'),confirm:z.literal(true),operation_id:owner,
 token:z.string().regex(/^\d{1,16}\.[a-f0-9-]{36}\.[a-f0-9]{64}$/)
});
const action=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('usage'),limit_bytes:z.int().positive().default(1024**3)}),preview,confirm
]);
const ttl=300000;

// Only the local SQLite files are measured. Never recurse into task folders or follow links.
function usage(limit:number){
 const {db}=store();
 let bytes=0;
 for(const name of ['relay.sqlite','relay.sqlite-wal','relay.sqlite-shm']){
  const st=fs.lstatSync(path.join(dataRoot,name),{throwIfNoEntry:false});
  if(st?.isFile()&&st.nlink===1)bytes+=st.size;
 }
 const fts5=db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get()?.enabled===1;
 return {bytes,limit_bytes:limit,ratio:bytes/limit,warning:bytes>=limit?'limit':bytes>=limit*.8?'near':null,
  scope:'sqlite',fts5,local_only:true};
}

function scan(s:Store,filter:Filter,now:number){
 const {since=0,until=Number.MAX_SAFE_INTEGER,assistant_id,project_id,mode}=filter;
 const eligible:{id:string,version:number}[]=[];
 let bytes=0,protected_count=0;
 const fingerprint=createHash('sha256');
 const sql='SELECT * FROM memories WHERE updated BETWEEN ? AND ?'+
  (mode==='expired'?' AND expires<=?':'')+' ORDER BY id';
 for(const row of s.db.prepare(sql).iterate(since,until,...(mode==='expired'?[now]:[]))){
  const item=decodeMemory(s,String(row.scope),row);
  if((assistant_id&&item.assistant_id!==assistant_id)||(project_id&&item.project_id!==project_id))continue;
  // Older records without authenticated ownership metadata cannot be selected for mass removal.
  if(protectedMemory(s,item)){protected_count++;continue}
  eligible.push({id:item.id,version:item.version});
  bytes+=Buffer.byteLength(String(row.body));
  fingerprint.update(JSON.stringify([item.id,item.version,row.scope,row.body]));
 }
 return {eligible,bytes,protected_count,digest:fingerprint.digest('hex')};
}

export function localRetentionAction(input:unknown){
 const p=action.parse(input);
 if(p.op==='usage')return usage(p.limit_bytes);
 const {assistant_id,project_id,since,until,mode}=p;
 const filter={assistant_id,project_id,since,until,mode};
 if(!assistant_id&&!project_id&&since===undefined&&until===undefined)fail('请选择助手、项目或更新时间范围');
 if(since!==undefined&&until!==undefined&&since>until)fail('时间范围无效');
 const proof=(s:Store,expires:number,nonce:string,digest:string)=>
  s.vault.digest('retention-v1:'+JSON.stringify([filter,expires,nonce,digest]));
 if(p.op==='preview'){
  const s=store(),now=Date.now(),expires_at=now+ttl,nonce=randomUUID();
  const {eligible,bytes,protected_count,digest}=scan(s,filter,now);
  const token=[expires_at,nonce,proof(s,expires_at,nonce,digest)].join('.');
  return {token,expires_at,filter,count:eligible.length,bytes,protected_count,preview_only:true,local_only:true};
 }
 // Recompute the exact selection under the writer lock, including task and lease state.
 // Receipts contain only counts. A retried confirmation must never run a second selection.
 return transaction(s=>once(s,'retention-v1',p.operation_id,[filter,p.token],()=>{
  const [stamp,nonce,signature]=p.token.split('.'),expires=Number(stamp),now=Date.now();
  if(!Number.isSafeInteger(expires)||now>=expires||expires>now+ttl)fail('预览已过期，请重新预览');
  const {eligible,bytes,protected_count,digest}=scan(s,filter,now);
  if(proof(s,expires,nonce,digest)!==signature)fail('清理范围或内容已变化，请重新预览');
  const remove=s.db.prepare('DELETE FROM memories WHERE id=? AND version=? AND pinned=0');
  for(const item of eligible){
   if(remove.run(item.id,item.version).changes!==1)fail('记忆已变化，请重新预览');
  }
  return {deleted:eligible.length,bytes,protected_count,confirmed:true,local_only:true};
 }));
}
