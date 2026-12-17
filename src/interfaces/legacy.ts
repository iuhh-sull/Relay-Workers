import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {fail} from '../policy.js';
import {read} from '../state.js';
import {once,transaction} from '../storage/database.js';

export const legacyWrites=new Set(['worker_project','worker_spawn','worker_batch','worker_message','worker_cancel','worker_close']);
export const optionalVersion={
 operation_id:z.string().trim().min(1).max(128).optional(),expected_version:z.int().nonnegative().optional()
};

// Legacy operations may cross the process boundary. Reserve before starting any such work.
// If the process stopped before recording its receipt, a user must reconcile the task first.
export async function legacyCall(name:string,input:any,run:(v:any)=>Promise<any>|any){
 const {operation_id,expected_version,...fields}=input;
 if(operation_id===undefined&&expected_version===undefined)return run(fields);
 if(!operation_id||expected_version===undefined)fail('请同时传入操作编号和预期版本');
 return recordedCall('legacy',operation_id,[name,fields,expected_version],()=>{
  const current=fields.job_id?read(fields.job_id).event:0;
  if(expected_version!==current)fail('任务版本冲突，请刷新');
 },()=>run(fields.job_id?input:fields));
}

// A synchronous preflight and the durable reservation share a transaction.
// Never hold the SQLite writer lock while waiting for an external receipt.
export async function recordedCall(scope:string,operation:string,payload:unknown,preflight:()=>void,run:()=>any){
 const ticket=randomUUID();
 const prior=transaction(s=>{
  const owner=once(s,scope,operation,payload,()=>{
   preflight();
   return ticket;
  });
  if(owner===ticket)return;
  const key='legacy:'+owner;
  const saved=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  if(!saved)fail('操作已登记，结果尚未确认，请核对任务状态，禁止重复执行');
  return s.vault.open<unknown>(key,saved.value);
 });
 if(prior!==undefined)return prior;
 const result=await run();
 const key='legacy:'+ticket;
 transaction(s=>{
  s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,result));
 });
 return result;
}
