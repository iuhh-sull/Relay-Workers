import type {Files} from './bundle.js';
import {copyFinding} from '../privacy.js';

export type CopyFinding={
 file:string,
 reason:'credentials'|'identity'|'private_address'|'path'|'link'|'unsupported'|'unreadable'|'script'|'native',
 line?:number,column?:number
};
export type CopyReport={
 warnings:CopyFinding[],restricted:CopyFinding[],warning_count:number,restricted_count:number
};
// The public report is capped. Decisions must also cover matches beyond it.
const sensitive=new WeakMap<Files,CopyFinding[]>();
export const reviewItems=(files:Files)=>sensitive.get(files)??[];
export const needsReview=(hit:CopyFinding)=>['credentials','identity','private_address'].includes(hit.reason);
export function emptyCopyReport():CopyReport{
 return {warnings:[],restricted:[],warning_count:0,restricted_count:0};
}
export function addWarning(files:Files,finding:CopyFinding|undefined){
 if(!finding)return;
 const report=files.copy_report??=emptyCopyReport();
 report.warning_count++;
 if(report.warnings.length<500)report.warnings.push(finding);
}
// Scripts and native Python modules are data in the isolated copy. Do
// not suggest that they were run, installed or approved for host execution.
export function recordInput(files:Files,file:string,finding:CopyFinding|undefined){
 if(finding&&needsReview(finding)){
  if(!sensitive.has(files))sensitive.set(files,[]);
  sensitive.get(files)!.push(finding);
 }
 addWarning(files,finding??(/\.ps1$/i.test(file)?{file,reason:'script'}:
  /\.pyd$/i.test(file)?{file,reason:'native'}:undefined));
}
export function addRestricted(files:Files,finding:CopyFinding){
 const report=files.copy_report??=emptyCopyReport();
 report.restricted_count++;
 if(report.restricted.length<500)report.restricted.push(finding);
}
export function textWarning(text:string,file:string,mask=false):CopyFinding|undefined{
 const hit=copyFinding(text,mask,file);
 if(!hit)return;
 const reason=hit.kind==='身份信息'?'identity':hit.kind==='私有地址'||hit.kind==='用户目录'?'private_address':'credentials';
 return {file,reason,line:hit.line,column:hit.column};
}
