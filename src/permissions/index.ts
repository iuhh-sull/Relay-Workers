import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {base,assistantId,change,current} from '../config/records.js';
import {checkText,fail} from '../task-policy.js';

const label=z.string().min(1).max(180).regex(/^[^\x00-\x1f\x7f*]+$/).transform(v=>checkText(v));
export const scopeSchema=z.strictObject({
 project:label,provider:label,source:label,tool:label,operation:label,purpose:label,
 resource:label,digest:z.string().regex(/^[a-f0-9]{64}$/).optional()
});
export type Scope=z.infer<typeof scopeSchema>;
type Grant={id:string,scope:Scope,status:'pending'|'active'|'revoked',expiresAt:number};
const input=z.strictObject({...base,op:z.enum(['list','check','request','approve','revoke','narrow']).default('list'),
 scope:scopeSchema.optional(),id:z.uuid().optional(),expiresAt:z.int().positive().optional()});
function grants(assistant_id:string){
 return current<Grant[]>('permissions',assistant_id,[]);
}
function effective(g:Grant,now:number){
 return g.status==='active'&&g.expiresAt>now;
}
// Only runtime adapters may construct a capability check for a real operation.
// Never carry a previous positive check across an await, approval or task handoff.
export function checkPermission(assistant:string,scope:Scope){
 const assistant_id=assistantId.parse(assistant);
 const {data,version}=grants(assistant_id),now=Date.now();
 const parsed=scopeSchema.parse(scope);
 const applicable=data.filter(g=>effective(g,now)&&isDeepStrictEqual({...g.scope,operation:parsed.operation},parsed));
 const grant=applicable.find(g=>g.scope.operation===parsed.operation);
 return {assistant_id,version,allowed:!!grant,id:grant?.id,expiresAt:grant?.expiresAt,
  allowedOperations:applicable.map(g=>g.scope.operation),missing:grant?[]:[parsed.operation],
  alternative:!grant&&applicable.some(g=>g.scope.operation==='read')?'read':undefined,
  reason:grant?undefined:'授权缺失、范围不符、已撤销或已过期，请本人确认该操作',requiresApproval:!grant};
}
function service(request:unknown,local:boolean){
 const v=input.parse(request),{assistant_id,op,scope,id,expiresAt}=v;
 if(op==='list'){
  const {version,data}=grants(assistant_id),now=Date.now();
  return {assistant_id,version,items:data.map(g=>({...g,effective:effective(g,now)}))};
 }
 if(op==='check')return checkPermission(assistant_id,scope??fail('缺少权限范围'));
 if(!local&&op!=='request')fail('只能由本人在本机确认或撤销');
 return change<Grant[],{assistant_id:string,version:number,item:Grant}>('permissions',v,[],local,prior=>{
  const data=prior.data,now=Date.now();
  let item:Grant;
  if(op==='request'){
   if(!scope||!expiresAt||expiresAt<=now)fail('缺少权限范围或有效期限');
   const existing=data.find(g=>g.expiresAt>now&&g.status!=='revoked'&&isDeepStrictEqual(g.scope,scope));
   if(existing)fail('已有同范围申请或有效授权，请先检查权限');
   item={id:randomUUID(),scope,status:'pending',expiresAt};
   data.push(item);
  }else{
   item=data.find(g=>g.id===id)??fail('授权记录不存在');
   if(op==='revoke')item.status='revoked';
   else{
    if((op==='approve'?item.status!=='pending':item.status!=='active')||item.expiresAt<=now)fail('授权状态已变化或已过期');
    if(expiresAt!==undefined){
     if(expiresAt<=now||expiresAt>item.expiresAt)fail('只能缩短授权期限');
     item.expiresAt=expiresAt;
    }
    if(scope&&!isDeepStrictEqual(scope,item.scope))fail('权限范围变化，请重新申请');
    item.status='active';
   }
  }
  return {data,result:{assistant_id,version:prior.version+1,item}};
 });
}
export const permissionAction=(request:unknown)=>service(request,false);
export const localPermissionAction=(request:unknown)=>service(request,true);
