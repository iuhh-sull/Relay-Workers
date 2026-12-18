import {legacySite} from '../config/legacy-sites.js';
import fs from 'node:fs';
import {readBudgetAt,type Budget} from '../config/budget.js';
export type {Budget} from '../config/budget.js';
import {state,dataRoot} from '../config/paths.js';

const readBudget=(configured?:Budget)=>readBudgetAt(state,configured);
export type Sample={cpuPercent:number|null,rssBytes:number|null,diskFreeBytes:number|null};
export type Sampler=()=>Partial<Sample>;

let previous:{at:number,ticks:number}|undefined;
let lastCpu:number|null=null;
function cpu(){
 const at=performance.now(),usage=process.cpuUsage(),ticks=usage.user+usage.system;
 if(!previous){previous={at,ticks};return null}
 const elapsed=at-previous.at;
 // A burst of diagnostic reads must not reset the sampling interval.
 if(elapsed>=250){
  lastCpu=(ticks-previous.ticks)/(10*elapsed);
  previous={at,ticks};
 }
 return lastCpu;
}
function measure(fn:()=>number|null|undefined){
 try{
  const n=fn();
  return typeof n==='number'&&Number.isFinite(n)&&n>=0?n:null;
 }catch{return null}
}
export function sampleProcess():Sample{
 return {cpuPercent:measure(cpu),rssBytes:measure(()=>process.memoryUsage.rss()),
  diskFreeBytes:measure(()=>{
   const disk=fs.statfsSync(dataRoot,{bigint:true});
   return Number(disk.bavail*disk.bsize);
  })};
}
// A sample may take long enough for the owner to change scheduler.json.
// Compare normalized policy again while holding the admission writer lock.
export function budgetMatches(snapshot:Budget,configured?:Budget){
 const next=readBudget(configured);
 if(!next)return false;
 return JSON.stringify({...next,slots:next.slots??17,diskReserveBytes:next.diskReserveBytes??64*1024*1024})===JSON.stringify(snapshot);
}
// This is a local reservation for clients outside the task database, never a
// measurement of other windows. byProvider already limits this plugin alone.
export function providerBudget(provider:string,ceiling:number,configured?:Budget|null,occupiedJobIds:readonly string[]=[]){
 const budget=configured===null?null:readBudget(configured);
 const occupied_job_ids=[...new Set(occupiedJobIds)].sort();
 // Concurrent subagents occupy extra slots under a single task identity.
 const occupied=occupiedJobIds.length;
 if(!budget)return {ceiling,external:null,limit:0,occupied,occupied_job_ids};
 const site=budget.sites?.[provider];
 ceiling=site?.concurrency??ceiling;
 const external=site?.reserved?site.reserved.main+site.reserved.other:legacySite(provider)?
  budget.externalSlots?.[provider as keyof NonNullable<Budget['externalSlots']>]??legacySite(provider)!.external:0;
 const limit=site?.paused?0:Math.min(Math.max(0,ceiling-external),budget.byProvider?.[provider]??ceiling);
 return {ceiling,external,limit,occupied,occupied_job_ids};
}

export function resourceLimits(occupied:number,sample:Sampler=sampleProcess,configured?:Budget){
 const parsed=readBudget(configured),budget=parsed??{};
 let raw:Partial<Sample>={};
 try{raw=sample()}catch{/* Missing observations are explicit below. */}
 const observed:Sample={cpuPercent:measure(()=>raw.cpuPercent),rssBytes:measure(()=>raw.rssBytes),
  diskFreeBytes:measure(()=>raw.diskFreeBytes)};
 const {cpuPercent,rssBytes,diskFreeBytes}=observed;
 const {maxCpuPercent,maxRssBytes,diskReserveBytes=64*1024*1024}=budget;
 const blocked:string[]=[];
 if(!parsed)blocked.push('invalid_budget');
 let free=Math.max(0,(budget.slots??17)-occupied);
 if(!free)blocked.push('global_slots');
 // Reserve headroom for active turns and short-lived admission holds.
 const restrict=(kind:string,headroom:number|null,perSlot?:number)=>{
  if(headroom===null){blocked.push(kind+'_unknown');return}
  const available=headroom<=0?0:perSlot?Math.max(0,Math.floor(headroom/perSlot)-occupied):Infinity;
  if(!available)blocked.push(kind);
  free=Math.min(free,available);
 };
 if(maxCpuPercent!==undefined)restrict('cpu',cpuPercent===null?null:maxCpuPercent-cpuPercent,budget.cpuPerSlot);
 if(maxRssBytes!==undefined)restrict('memory',rssBytes===null?null:maxRssBytes-rssBytes,budget.memoryPerSlot);
 if(diskReserveBytes||budget.diskPerSlot)
  restrict('disk',diskFreeBytes===null?null:diskFreeBytes-diskReserveBytes,budget.diskPerSlot);
 return {observed,budget:{...budget,slots:budget.slots??17,diskReserveBytes},occupied,
  free:blocked.length?0:free,blocked};
}
