import {blockedCopyPath} from '../../shared/copy-path.js';
import {fail} from '../core/errors.js';
import {copyFinding,hasCredential,hasPrivateAddress} from '../privacy.js';

const privateText=/(?:[A-Z]:[\\/]+(?:Users|Documents and Settings)[\\/]|\/(?:home|Users)\/[^/]+\/)|(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b|\b\d{17}[\dX]\b/i;
const risky=(s:string,copy=false)=>privateText.test(s)||hasCredential(s)||hasPrivateAddress(s,copy);
export function checkCopyText(s:string,name='',mask=false){
 const hit=copyFinding(s,mask);
 if(hit){
  const file=name&&!blockedCopyPath(name)&&!risky(name)?name:'所选副本';
  fail('材料可能含凭据、身份信息或私有地址 · '+file+' 第 '+hit.line+' 行第 '+hit.column+' 列 · '+hit.kind+
   (hit.kind==='身份信息'?'。可勾选仅本单遮蔽，或排除该文件。':'。请先脱敏，或用 .relayprivacy 排除该文件。'));
 }
 return s;
}
export function checkText(s:string){if(risky(s))fail('材料可能含凭据、身份信息或私有地址，先由主端脱敏');return s}
export function safeName(s:string){
 if(blockedCopyPath(s)||risky(s)) fail('路径未获授权');
 return s
}
