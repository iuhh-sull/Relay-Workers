import {sitePolicy} from './site-access.js';
import {fail} from '../core/errors.js';

// Resolve once per logical request. Retries use the already checked wire body.
export function responsePolicy(provider:string){
 const site=sitePolicy(provider);
 const mib=site?.request_mib??8;
 const bytes=mib*1024*1024;
 const tooLarge=()=>fail('请求超过本站 '+mib+' MiB 上限，尚未发送。请使用 Compact 压缩历史、缩减附件，或在站点与限额中调整。');
 // v2.4.1 used the old boolean for an advisory CLI checkbox. It still
 // controlled strict SDK delivery, but cannot prove an opt-in for the CLI.
 const strict=site?.effort_policy==='strict';
 return {strict:strict||site?.effort_policy===undefined&&site?.strict_effort===true,strictCLI:strict,encodedMax:Math.ceil(bytes/3)*4,tooLarge,
  check(n:number,warn?:(message:string)=>void){
   if(n>bytes)tooLarge();
   if(n>=bytes*.8)warn?.('当前请求已达到本站 '+mib+' MiB 上限的 80%，建议在下一轮前使用 Compact。');
  }};
}
