import {canStreamWorkspace,terminalCalm} from '../permissions/writeback.js';
import {boundWorkspace} from '../permissions/workspaces.js';
import {messages,read,type RecordJob} from '../state.js';
import type {evidenceRow} from './execution.js';
import {refreshBeforeTurn,workspaceSyncSummary} from './workspace-sync.js';

// One per live PTY. A command arms a single scan, never a polling timer.
// The owner drains it only after reconciling all concurrent tool receipts.
export class CommandRefresh {
 private pending=false;
 private failure?:'batch'|'await-success'|'turn';
 private next=0;
 observe(row:ReturnType<typeof evidenceRow>){
  if(row.state==='started'||!['run','write_file','edit_file','apply_patch'].includes(row.tool))return;
  // A normal shell exit is recoverable. Missing receipts, signals, timeouts
  // and failed file operations still require a complete saved answer.
  const complete=row.state==='finished'&&!row.interrupted&&!row.uncertain&&!!row.result_sha256;
  const shell=row.tool==='run';
  const ok=shell?row.code===0&&row.timeout===false:
   (row.code===undefined||row.code===0)&&!row.timeout;
  if(complete&&ok){
   this.pending=true;
   if(this.failure==='await-success')this.failure=undefined;
  }else if(complete&&shell&&row.timeout===false&&row.code>0&&row.code<=255){
   if(this.failure!=='turn')this.failure='batch';
  }else this.failure='turn';
 }
 finishTurn(){
  this.pending=false;
  this.failure=undefined;
 }
 clearToWrite(r:RecordJob){
  if(this.failure)return false;
  const s=workspaceSyncSummary(r);
  return !!s?.available&&(!s.state||s.state==='done')&&!s.unknown&&!s.unsent&&!s.conflicts&&
   !s.review_required&&!messages(r.id).length;
 }
 flush(r:RecordJob,now=Date.now(),beforeRequest=false){
  // Only the reconciled request boundary closes a batch. An idle tick
  // cannot split siblings, and the failed batch itself stays write-blocked.
  if(beforeRequest&&this.failure==='batch')this.failure='await-success';
  if(!this.pending)return;
  this.pending=false;
  const ctx=r.context;
  if(!r.job.bundle||!ctx?.workspaceVersion||r.pid!==process.pid||!['running','answered'].includes(r.status)||
     !terminalCalm(r))return;
  const w=boundWorkspace(r.job.bundle,ctx.workspaceVersion);
  if(!w||!canStreamWorkspace(w))return;
  const sync=workspaceSyncSummary(r);
  // Leave manual writes, unresolved receipts and FIFO refreshes to their
  // existing owners. A conflict must not cause repeated automatic puts.
  if(!sync?.available||sync.state&&sync.state!=='done'||sync.unknown||sync.unsent||
     sync.conflicts||sync.review_required||messages(r.id).length)return;
  // A manual or FIFO sync supersedes a delayed scan even during cooldown.
  // The next request may produce the final answer. Drain the batch before
  // forwarding it, even if the periodic idle scan is still cooling down.
  if(!beforeRequest&&now<this.next){this.pending=true;return}
  const live=read(r.id);
  if(live.pid!==r.pid||live.revision!==r.revision||live.generation!==r.generation)return;
  this.next=now+2000;
  return refreshBeforeTurn(r);
 }
}
