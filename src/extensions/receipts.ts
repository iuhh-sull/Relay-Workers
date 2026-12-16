import {createHash} from 'node:crypto';
import {checkPermission,type Scope} from '../permissions/index.js';
import {fail} from '../task-policy.js';

export type Receipt={
 id:string,kind:'skill'|'rules'|'mcp'|'plugin'|'hook',digest:string,
 sha256:string,generation:number,grant:string,at:number
};
type Proof={scope:Scope,receipt:Receipt};
const latest=new Map<string,Proof>();
const key=(assistant:string,id:string)=>JSON.stringify([assistant,id]);
export const hashBytes=(data:Uint8Array|string)=>createHash('sha256').update(data).digest('hex');
export function approval(assistant:string,scope:Scope){
 const check=checkPermission(assistant,scope);
 if(!check.allowed||!check.id)fail('缺少有效授权，或授权已撤销');
 return hashBytes(check.id);
}
export function remember(assistant:string,scope:Scope,receipt:Receipt){
 const k=key(assistant,receipt.id);
 latest.delete(k);
 latest.set(k,structuredClone({scope,receipt}));
 if(latest.size>512)latest.delete(latest.keys().next().value!);
}
export function forget(assistant:string,id:string){latest.delete(key(assistant,id))}
export function loaded(assistant:string,id:string,generation:number,digest:string){
 const proof=latest.get(key(assistant,id));
 if(!proof)return;
 const {receipt,scope}=proof;
 if(receipt.generation===generation&&receipt.digest===digest){
  const check=checkPermission(assistant,scope);
  if(check.allowed&&check.id&&hashBytes(check.id)===receipt.grant)return {...receipt};
 }
 forget(assistant,id);
}
