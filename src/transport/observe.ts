import type {Sample} from './timing.js';

// Optional host observer. Never pass the request, headers, model or response.
type Listener=(provider:string,logical:object)=>((sample:Sample)=>void)|undefined;
let listener:Listener|undefined;
export function observeAttempts(next:Listener){
 listener=next;
 return ()=>{if(listener===next)listener=undefined};
}
export function observeAttempt(provider:string,logical:object){
 try{return listener?.(provider,logical)}catch{return}
}
