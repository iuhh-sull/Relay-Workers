import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {magpieName} from '../../shared/magpie.js';
import {prepareMagpie,probeMagpie,type MagpieHost} from '../runtime/magpie-host.js';
import {running} from '../orchestration/leases.js';
import {currentDeskPort,safeEnv} from '../gateway.js';
import {registryHash,syncRegisteredSites} from '../config/registered.js';
import {readBudgetAt} from '../config/budget.js';
import {destination} from '../config/site-access.js';
import {refreshLocation,state} from '../config/paths.js';
import {config,fail,profileIssue,type Provider} from '../task-policy.js';
import {rehearsal} from '../core/variant.js';
import {store,transaction,type Store} from '../storage/database.js';
import {migrationActive} from './storage.js';

const key='magpie:startup:v1';
const host:MagpieHost={
 probe:url=>probeMagpie(url,currentDeskPort()),
 prepare:()=>prepareMagpie(safeEnv()),
 alive:running,pause:()=>delay(400)
};
type Status='starting'|'listening'|'missing'|'unverified'|'unsupported'|'failed'|'unknown'|'unavailable';
type Attempt={id:string,at:number,pid?:number,states:Record<string,Status>};
const active=(v:Attempt)=>Object.values(v.states).includes('starting')&&Date.now()-v.at<20000&&Date.now()>=v.at;
function last(s:Store){
 const value=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
 if(value)return s.vault.open<Attempt>(key,value);
}
function save(s:Store,v:Attempt){
 s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,v));
}
function enabled(id:string,p:Provider){
 if(p.registered&&p.backend==='codex'&&p.endpoint_scope==='loopback')
  return p.magpie_autostart??(magpieName(id)?true:undefined);
}

export function magpieInfo(id:string,p:Provider,paused=false){
 const on=enabled(id,p);
 if(on===undefined)return;
 if(!on||paused)return {enabled:on,status:paused?'paused':'disabled'};
 const prior=last(store()),status=prior?.states[destination(p)];
 if(!prior||!status||status==='starting'&&!active(prior))return {enabled:true,status:'idle'};
 return {enabled:true,status,checked_at:prior.at};
}

function targets(){
 syncRegisteredSites();
 const budget=readBudgetAt(state);
 if(!budget||migrationActive()||profileIssue||rehearsal)return [];
 return Object.entries(config.providers)
  .filter(([id,p])=>enabled(id,p)&&!budget.sites?.[id]?.paused)
  .map(([id,p])=>({id,url:p.baseURL,binding:destination(p)}));
}

// One local gateway may have multiple registered aliases. Hold one short,
// encrypted claim across the MCP and desk processes. No database lock is
// held during port checks or while waiting for a child to become ready.
export async function startMagpie(requested?:string,driver:MagpieHost=host){
 if(rehearsal||profileIssue||migrationActive())return;
 refreshLocation();
 const sites=targets();
 if(requested&&!sites.some(site=>site.id===requested))fail('请在本机 Magpie 站点启用联动并恢复站点');
 if(!sites.length)return;
 const attempt=transaction(s=>{
  const prior=last(s);
  if(prior&&(active(prior)||!requested&&Date.now()>=prior.at&&Date.now()-prior.at<4000&&
    sites.every(site=>prior.states[site.binding])))return;
  const claim:Attempt={id:randomUUID(),at:Date.now(),pid:prior?.pid,
   states:Object.fromEntries(sites.map(site=>[site.binding,'starting']))};
  save(s,claim);
  return claim;
 });
 if(!attempt)return;
 const mark=(status:Status)=>{for(const site of sites)attempt.states[site.binding]=status};
 const stillCurrent=()=>{
  const live=targets();
  return sites.every(site=>live.some(s=>s.id===site.id&&s.binding===site.binding));
 };
 const check=async()=>{
  const statuses=await Promise.all(sites.map(site=>driver.probe(site.url)));
  if(statuses.every(s=>s==='closed'))return false;
  sites.forEach((site,i)=>{
   const status=statuses[i];
   attempt.states[site.binding]=status==='closed'?'unavailable':status;
  });
  return true;
 };
 try{
  if(await check())return;
  if(!attempt.pid||!driver.alive(attempt.pid)){
   attempt.pid=undefined;
   const launch=await driver.prepare();
   if(typeof launch!=='function')return mark(launch);
   if(!stillCurrent()||await check())return;
   // Recheck the binding, switch, pause state and claim at the actual
   // launch point. Record the PID before another process can take over.
   transaction(s=>{
    if(last(s)?.id!==attempt.id||!active(attempt)||!stillCurrent())return;
    attempt.pid=launch();
    save(s,attempt);
   });
  }
  if(!attempt.pid)return mark('unavailable');
  const end=Date.now()+5500;
  for(let n=0;n<12&&Date.now()<end;n++){
   await driver.pause();
   if(!stillCurrent()||await check())return;
   if(!driver.alive(attempt.pid))return mark('failed');
  }
  mark('unavailable');
 }catch{
  mark('failed');
 }finally{
  if(!migrationActive())transaction(s=>{
   if(last(s)?.id!==attempt.id)return;
   for(const [id,status] of Object.entries(attempt.states))if(status==='starting')delete attempt.states[id];
   attempt.at=Date.now();
   save(s,attempt);
  });
 }
}

export function followMagpie(){
 if(rehearsal)return;
 setImmediate(()=>{
  void startMagpie().catch(()=>console.error('Magpie 联动未完成，请在站点与限额中重试'));
 }).unref();
}

const retry=z.strictObject({provider:z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/),expected_hash:z.string().regex(/^[0-9a-f]{64}$/)});
export async function retryMagpie(input:unknown){
 const q=retry.parse(input);
 if(rehearsal||q.expected_hash!==registryHash())fail('站点列表已变更，请重新打开核对');
 await startMagpie(q.provider);
 return {ok:true,provider:q.provider};
}
