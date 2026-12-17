import {z} from 'zod';
import {once,store,transaction,type Store} from '../storage/database.js';
import {checkText} from '../permissions/material.js';
import {fail} from '../core/errors.js';

type Domain='instruction_profile'|'task_limits'|'config'|'project_config'|'permissions'|'extensions';
import {assistantId} from './fields.js';
export {assistantId};
export const base={assistant_id:assistantId,operationId:z.string().trim().min(1).max(128).optional(),expectedVersion:z.int().nonnegative().optional()};
type Request=z.infer<z.ZodObject<typeof base>>&{op:string};
type RecordVersion<T>={assistant_id:string,version:number,op:string,at:number,data:T};
function db(){
 const s=store();
 s.db.exec('CREATE TABLE IF NOT EXISTS policy_records(domain TEXT,owner TEXT,version INTEGER,body TEXT NOT NULL,PRIMARY KEY(domain,owner,version)) WITHOUT ROWID');
 return s;
}
function unpack<T>(s:Store,domain:Domain,row:any){
 return s.vault.open<RecordVersion<T>>(domain+':'+row.owner+':'+row.version,row.body);
}
export function records<T>(domain:Domain,assistant_id?:string,version?:number):RecordVersion<T>[]{
 const s=db();
 if(assistant_id===undefined){
  const rows=s.db.prepare('SELECT p.* FROM policy_records p JOIN (SELECT owner,max(version) AS version FROM policy_records WHERE domain=? GROUP BY owner) USING(owner,version) WHERE domain=?').all(domain,domain);
  return rows.map(row=>unpack<T>(s,domain,row));
 }
 const key=s.vault.digest(checkText(assistant_id));
 const rows=version===undefined?
  s.db.prepare('SELECT * FROM policy_records WHERE domain=? AND owner=? ORDER BY version DESC LIMIT 100').all(domain,key):
  s.db.prepare('SELECT * FROM policy_records WHERE domain=? AND owner=? AND version=?').all(domain,key,version);
 return rows.map(row=>unpack<T>(s,domain,row));
}
export function current<T>(domain:Domain,assistant_id:string,initial:T,version?:number):RecordVersion<T>{
 const s=db();
 if(version===undefined){
  const row=s.db.prepare('SELECT * FROM policy_records WHERE domain=? AND owner=? ORDER BY version DESC LIMIT 1').get(domain,s.vault.digest(checkText(assistant_id)));
  if(row)return unpack<T>(s,domain,row);
 }else if(version!==0)return records<T>(domain,assistant_id,version)[0]??fail('版本不存在');
 return {assistant_id,version:0,op:'initial',at:0,data:initial};
}
export function change<T,R>(domain:Domain,request:Request,initial:T,local:boolean,
 update:(r:RecordVersion<T>)=>{data:T,result:R}):R{
 const {assistant_id,operationId,expectedVersion,op}=request;
 if(!operationId||expectedVersion===undefined)fail('修改需要操作编号和预期版本');
 return transaction(s=>{
  const owner=s.vault.digest(checkText(assistant_id));
  return once(s,domain+':'+owner+':'+(local?'local':'api'),operationId,request,()=>{
   const prior=current(domain,assistant_id,initial);
   if(prior.version!==expectedVersion)fail('版本已变化，请刷新后重试');
   const {data,result}=update(prior);
   const version=expectedVersion+1;
   const body=s.vault.seal(domain+':'+owner+':'+version,{assistant_id,version,op,at:Date.now(),data});
   s.db.prepare('INSERT INTO policy_records VALUES (?,?,?,?)').run(domain,owner,version,body);
   return result;
  });
 });
}
