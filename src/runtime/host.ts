import {bindAppServer,compactConnected,interruptJob,runtimeCapabilities,steerJob,type AuthorizedRuntime} from './connections.js';

export type HostBindingV1=AuthorizedRuntime&{apiVersion:1};
function bind(id:string,options:HostBindingV1){
 if(options?.apiVersion!==1)throw Error('不兼容的运行时接口版本');
 for(const f of [options.afterTurn,options.verify,options.onHandoff,options.onRecovery]){
  if(f!==undefined&&typeof f!=='function')throw Error('无效运行时回调')
 }
 if(options.afterTurn&&!options.verify)throw Error('自动压缩必须提供历史核验回调');
 return bindAppServer(id,options)
}

// Shared by the in-process desktop and MCP host. No transport discovery or HTTP binding.
export const runtimeHostV1=Object.freeze({
 apiVersion:1 as const,bind,capabilities:runtimeCapabilities,
 interrupt:interruptJob,steer:steerJob,compact:compactConnected
});
