import {blockedCopyPath} from '../../shared/copy-path.js';
import {fail,WorkerError} from '../core/errors.js';
import {copyFinding,hasCredential,hasPrivateAddress} from '../privacy.js';

const privateText=/(?:[A-Z]:[\\/]+(?:Users|Documents and Settings)[\\/]|\/(?:home|Users)\/[^/]+\/)|(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b|\b\d{17}[\dX]\b/i;
const risky=(s:string,copy=false)=>privateText.test(s)||hasCredential(s)||hasPrivateAddress(s,copy);
type CopyHit=NonNullable<ReturnType<typeof copyFinding>>;
export class CopyTextError extends WorkerError {
 readonly code='copy_sensitive';
 readonly kind:CopyHit['kind'];
 readonly line:number;
 readonly column:number;
 constructor(file:string,hit:CopyHit){
  super('材料可能含凭据、身份信息或私有地址 · '+file+' 第 '+hit.line+' 行第 '+hit.column+' 列 · '+hit.kind+
   (hit.kind==='身份信息'?'。可勾选仅本单遮蔽，或排除该文件。':'。请先脱敏，或用 .relayprivacy 排除该文件。'));
  this.kind=hit.kind;
  this.line=hit.line;
  this.column=hit.column;
 }
}
export function checkCopyText(s:string,name='',mask=false){
 const hit=copyFinding(s,mask,name);
 if(hit){
  const file=name&&!blockedCopyPath(name)&&!risky(name)?name:'所选副本';
  throw new CopyTextError(file,hit);
 }
 return s;
}
export function checkText(s:string){if(risky(s))fail('材料可能含凭据、身份信息或私有地址，先由主端脱敏');return s}
export function safeName(s:string,directory=false){
 if(blockedCopyPath(s,directory)||risky(s)) fail('路径未获授权');
 return s
}
