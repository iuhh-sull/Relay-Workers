import {reportedUsage} from './timing.js';
import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {openGatewayDatabase} from './window-db.js';
import {dataRoot,onLocationChange,requireCurrentLocation} from '../config/paths.js';
import {fail} from '../policy.js';

export const MAX_WINDOW_MS=86400000;
const DEFAULT_WINDOW_MS=60000;
type Limit={limit:number,windowMs:number};
export type WindowPolicy={requests?:Limit,tokens?:Limit};
type Resource='requests'|'tokens';
export type WindowReason=Resource|'estimate';
export type Reservation={ok:true,ticket:string}|{ok:false,nextAt:number|null,reasons:WindowReason[]};
type Counts={requests:number,tokens:number};
export type WindowInspection=Counts&{
 provider:string,reported:number,estimated:number,unknown:number,cached:number,pending:number,
 requestWindowMs:number,tokenWindowMs:number,requestLimit:number|null,tokenLimit:number|null,
 reasons:Resource[],nextAt:number|null,byKind:Record<string,Counts>
};

const valid=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
function checkClock(now:number){
 if(!valid(now)||now>Number.MAX_SAFE_INTEGER-MAX_WINDOW_MS)fail('用量窗口时间无效');
}
function check(provider:string,policy:WindowPolicy,now:number){
 checkClock(now);
 if(typeof provider!=='string'||!/^[a-z][a-z0-9_-]{0,30}$/.test(provider))fail('用量站点编号无效');
 if(!policy||typeof policy!=='object'||Array.isArray(policy))fail('站点用量配置无效');
 for(const rule of [policy.requests,policy.tokens]){
  if(rule!==undefined&&(!rule||!valid(rule.limit)||!rule.limit||!valid(rule.windowMs)||
      !rule.windowMs||rule.windowMs>MAX_WINDOW_MS))fail('用量限制须为正整数，滚动窗口最长 24 小时');
 }
}

// One row per actual network attempt. No prompts, response bodies, model,
// job ids or authentication material are retained in the gateway database.
const schema=`
 CREATE TABLE IF NOT EXISTS rolling_attempt (
  ticket TEXT PRIMARY KEY, provider TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
  estimate INTEGER, actual INTEGER, cached INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1))
 ) STRICT;
 CREATE INDEX IF NOT EXISTS rolling_site ON rolling_attempt(provider,at);
 CREATE INDEX IF NOT EXISTS rolling_expiry ON rolling_attempt(at);
`;
const tokenValue='coalesce(actual,estimate,0)';

// The lower bound is open, so an attempt at t leaves the window exactly
// at t + windowMs. A small backward clock adjustment must not free a slot
// already consumed by another process with a more recent clock.
function blocked(db:DatabaseSync,provider:string,policy:WindowPolicy,now:number,counts:Counts,estimate:number){
 const reasons:Resource[]=[];
 let nextAt:number|null=null;
 const requests=policy.requests;
 if(requests&&counts.requests>=requests.limit){
  reasons.push('requests');
  const row=db.prepare('SELECT at FROM rolling_attempt WHERE provider=? AND at>? ORDER BY at LIMIT 1 OFFSET ?')
   .get(provider,now-requests.windowMs,counts.requests-requests.limit);
  if(!row)fail('请求窗口统计不一致');
  nextAt=Number(row.at)+requests.windowMs;
 }
 const tokens=policy.tokens;
 // An already full token window must expire even before a zero-estimate probe.
 if(tokens&&counts.tokens>tokens.limit-Math.max(1,estimate)){
  reasons.push('tokens');
  let need=counts.tokens-(tokens.limit-Math.max(1,estimate));
  const rows=db.prepare('SELECT at,'+tokenValue+' AS amount FROM rolling_attempt WHERE provider=? AND at>? ORDER BY at');
  for(const row of rows.iterate(provider,now-tokens.windowMs)){
   need-=Number(row.amount);
   if(need<=0){
    nextAt=Math.max(nextAt??0,Number(row.at)+tokens.windowMs);
    break;
   }
  }
  if(need>0)fail('Token 窗口统计不一致');
 }
 return {reasons,nextAt};
}

export class SqliteWindows{
 private db?:DatabaseSync;
 constructor(private fixedFolder?:string){}
 private get folder(){
  if(this.fixedFolder)return this.fixedFolder;
  requireCurrentLocation();
  return dataRoot;
 }
 private database(){
  return this.db??=openGatewayDatabase(this.folder,schema);
 }
 private transaction<T>(write:boolean,fn:(db:DatabaseSync)=>T){
  const db=this.database();
  db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
  try{
   const result=fn(db);
   db.exec('COMMIT');
   return result;
  }catch(error){
   if(db.isTransaction)db.exec('ROLLBACK');
   throw error;
  }
 }
 close(){this.db?.close();this.db=undefined}

 reserve(provider:string,policy:WindowPolicy,now:number,estimate:number|null|undefined,kind:string):Reservation{
  check(provider,policy,now);
  if(estimate!=null&&!valid(estimate))fail('Token 估算值无效');
  if(typeof kind!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(kind))fail('网络尝试类别无效');
  // This request cannot fit even an empty window. Do not enter a timed
  // retry loop, or consume a request slot for a call that never went out.
  if(policy.tokens&&(estimate??0)>policy.tokens.limit)return {ok:false,reasons:['estimate'],nextAt:null};
  return this.transaction<Reservation>(true,db=>{
   db.prepare('DELETE FROM rolling_attempt WHERE at<=?').run(now-MAX_WINDOW_MS);
   if(policy.requests||policy.tokens){
    const requests=policy.requests?Number(db.prepare('SELECT count(*) AS n FROM rolling_attempt WHERE provider=? AND at>?')
     .get(provider,now-policy.requests.windowMs)!.n):0;
    const tokens=policy.tokens?Number(db.prepare('SELECT total('+tokenValue+') AS n FROM rolling_attempt WHERE provider=? AND at>?')
     .get(provider,now-policy.tokens.windowMs)!.n):0;
    if(!valid(tokens))fail('Token 窗口统计超出可用范围');
    const gate=blocked(db,provider,policy,now,{requests,tokens},estimate??0);
    if(gate.reasons.length)return {ok:false,...gate};
   }
   const ticket=randomUUID();
   db.prepare('INSERT INTO rolling_attempt(ticket,provider,kind,at,estimate) VALUES(?,?,?,?,?)')
    .run(ticket,provider,kind,now,estimate??null);
   return {ok:true,ticket};
  });
 }

 // Only for a request that never reached its network callback. Never
 // withdraw after send, even if no bytes of the response were received.
 withdraw(ticket:string){
  return !!this.database().prepare('DELETE FROM rolling_attempt WHERE ticket=? AND settled=0').run(ticket).changes;
 }

 // A failure or stream interruption may initially supply no usable report.
 // A later authoritative total replaces the estimate in its original time
 // bucket exactly once. Repeated or conflicting reports never add a row.
 settle(ticket:string,usage:unknown,now:number){
  checkClock(now);
  if(typeof ticket!=='string'||!ticket||ticket.length>128)return false;
  const {tokens,cached}=reportedUsage(usage);
  return !!this.database().prepare(`UPDATE rolling_attempt SET settled=1,actual=?,cached=?
    WHERE ticket=? AND at>? AND actual IS NULL AND (settled=0 OR ? IS NOT NULL)`)
   .run(tokens,cached??0,ticket,now-MAX_WINDOW_MS,tokens).changes;
 }

 inspect(provider:string,policy:WindowPolicy,now:number):WindowInspection{
  check(provider,policy,now);
  const requestWindowMs=policy.requests?.windowMs??DEFAULT_WINDOW_MS;
  const tokenWindowMs=policy.tokens?.windowMs??DEFAULT_WINDOW_MS;
  const byKind:Record<string,Counts>=Object.create(null);
  return this.transaction(false,db=>{
   const rows=db.prepare(`
    SELECT kind,count(*) FILTER(WHERE at>$requests) AS requests,
      total(actual) FILTER(WHERE at>$tokens) AS reported,
      total(estimate) FILTER(WHERE at>$tokens AND actual IS NULL) AS estimated,
      count(*) FILTER(WHERE at>$tokens AND actual IS NULL AND estimate IS NULL) AS unknown,
      total(cached) FILTER(WHERE at>$tokens) AS cached,
      count(*) FILTER(WHERE at>$tokens AND settled=0) AS pending
    FROM rolling_attempt WHERE provider=$provider AND at>$since GROUP BY kind`)
    .all({$requests:now-requestWindowMs,$tokens:now-tokenWindowMs,$provider:provider,$since:now-Math.max(requestWindowMs,tokenWindowMs)});
   let requests=0,reported=0,estimated=0,unknown=0,cached=0,pending=0;
   for(const row of rows){
    const count=Number(row.requests),actual=Number(row.reported),local=Number(row.estimated);
    byKind[String(row.kind)]={requests:count,tokens:actual+local};
    requests+=count;reported+=actual;estimated+=local;
    unknown+=Number(row.unknown);cached+=Number(row.cached);pending+=Number(row.pending);
   }
   const tokens=reported+estimated;
   if(!valid(tokens))fail('Token 窗口统计超出可用范围');
   return {provider,requests,tokens,reported,estimated,unknown,cached,pending,byKind,requestWindowMs,tokenWindowMs,
    requestLimit:policy.requests?.limit??null,tokenLimit:policy.tokens?.limit??null,
    ...blocked(db,provider,policy,now,{requests,tokens},0)};
  });
 }
}

const shared=new SqliteWindows();
onLocationChange(()=>shared.close());
export const reserve=shared.reserve.bind(shared);
export const withdraw=shared.withdraw.bind(shared);
export const settle=shared.settle.bind(shared);
export const inspect=shared.inspect.bind(shared);
export const closeWindows=shared.close.bind(shared);
