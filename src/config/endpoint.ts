import {fail} from '../core/errors.js';
import {privateTarget,hasCredential} from '../privacy.js';

export const slotName=(id:string)=>'WORKER_'+id.toUpperCase().replaceAll('-','_')+'_KEY';

function checkPath(raw:string,url:URL){
 if(!url.hostname||url.hostname.endsWith('.')||url.hostname.includes('..')||
    /(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)||!/^\/[A-Za-z0-9._~\/-]*$/.test(url.pathname))
  fail('站点地址格式有误，请核对域名和基础路径');
 if(/\/(?:models|responses|chat\/completions)$/i.test(url.pathname.replace(/\/+$/,'')))
  fail('请填写 API 基础地址，例如 https://api.example.org/v1，去掉具体接口名');
}

// Parsing is local. The connection path also checks the actual address
// supplied to the socket, including any result of a later DNS refresh.
export function publicEndpoint(input:string){
 const raw=input.trim();
 if(!/^https:\/\/[^/]/i.test(raw)||/[\\?#@%\s\x00-\x1f\x7f]/.test(raw)||hasCredential(raw))
  fail('请使用公开 HTTPS 基础地址，不含账号、密钥、查询参数或片段');
 if(!URL.canParse(raw)||privateTarget(raw,true))fail('公开站点不可使用私有地址，本机回环请先切换接入类型');
 const url=new URL(raw);
 url.hostname=url.hostname.replace(/\.$/,'');
 checkPath(raw,url);
 return url.href.replace(/\/+$/,'');
}

// Match the original authority before URL normalization. Do not accept
// shortened IPv4, mapped addresses, DNS names or an implicit default port.
export function loopbackEndpoint(input:string){
 const parts=/^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]{1,5})(\/[a-zA-Z0-9._~\/-]*)?$/.exec(input);
 if(!parts||Number(parts[2])<1||Number(parts[2])>65535||/[\s\x00-\x1f\x7f]/.test(input)||hasCredential(input))
  fail('本机回环仅支持 http://127.0.0.1:端口 或 http://[::1]:端口，请去掉账号、密钥、查询参数和片段');
 const url=new URL(input);
 checkPath(input,url);
 // Keep even an explicit :80 in the saved binding. URL.href removes it.
 return 'http://'+parts[1]+':'+Number(parts[2])+url.pathname.replace(/\/+$/,'');
}

export function endpointFor(input:string,scope:'public'|'loopback'){
 if(scope==='loopback')return loopbackEndpoint(input);
 if(scope==='public')return publicEndpoint(input);
 return fail('未知的站点接入类型');
}
