import type {RecordJob} from '../state.js';
import type {ControlLease} from '../terminal/index.js';
import {boundary} from '../context/native.js';

// Send a fixed slash command only to an idle Relay-owned PTY. The client
// interprets text + Return in one write as a paste. Keep control until the
// request arrives so input from another tab cannot join the command.
export class CompactInput {
 private release?:()=>void;
 private enterAt=0;
 private expires=0;
 private attempted?:string;
 get busy(){return !!this.release}
 available(job:RecordJob){
  return !this.busy&&boundary(job)!==this.attempted&&job.context?.nativeCompact?.boundary!==boundary(job);
 }
 start(job:RecordJob,lease:ControlLease){
  this.release=lease.lockSwitch();
  this.attempted=boundary(job);
  this.enterAt=Date.now()+400;
  this.expires=Date.now()+10000;
  return Buffer.from('/compact').toString('base64');
 }
 tick(allowed:boolean){
  if(!this.busy)return '';
  if(Date.now()>this.expires||!allowed){
   const discard=this.enterAt!==0;
   this.finish();
   return discard?Buffer.from([21]).toString('base64'):'';
  }
  if(this.enterAt&&Date.now()>=this.enterAt){
   this.enterAt=0;
   return Buffer.from('\r').toString('base64');
  }
  return '';
 }
 finish(){this.release?.();this.release=undefined}
}
