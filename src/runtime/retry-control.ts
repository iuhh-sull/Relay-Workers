import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {WorkerError} from '../core/errors.js';
import type {RecordJob} from '../state.js';
import type {RetryNotice} from '../transport/retry.js';

// A stop belongs to one logical network exchange, never the PTY or a
// future message. A late marker cannot affect another user or agent turn.
export function retryMarker(folder:string,id?:string){
 if(id&&/^[0-9a-f]{32}$/.test(id))return path.join(folder,'stop-retry-'+id);
}
export class RetryControls {
 private active=new Map<string,{stop:AbortController,notice:RetryNotice}>();
 constructor(private job:RecordJob,private folder:string){}
 private publish(){
  this.job.retry=this.active.values().next().value?.notice;
 }
 poll(){
  for(const [id,{stop}] of this.active){
   const file=retryMarker(this.folder,id)!;
   if(!fs.existsSync(file))continue;
   try{fs.unlinkSync(file)}catch{/* The stop is still effective for this request. */}
   stop.abort(new WorkerError('已停止本轮重试'));
   this.active.delete(id);
  }
  this.publish();
 }
 exchange(){
  const id=randomUUID().replaceAll('-',''),stop=new AbortController();
  const retryState=(notice?:RetryNotice)=>{
   if(notice&&!stop.signal.aborted){
    this.active.set(id,{stop,notice:{...notice,retry_id:id}});
   }else if(!this.active.delete(id))return;
   this.publish();
  };
  return {stopRetry:stop.signal,retryState};
 }
}
