import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync} from 'node:fs';
import {get} from 'node:https';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {dataRoot,onLocationChange,requireCurrentLocation} from '../config/paths.js';
import {fail,WorkerError} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {knownCategory} from '../transport/categories.js';
import {observeAttempts} from '../transport/observe.js';
import {publicLookup} from '../transport/public-http.js';
import type {Sample} from '../transport/timing.js';

const numeric=(min:number,max:number)=>z.int().min(min).max(max);
export const preferences=z.strictObject({
 enabled:z.boolean(),public_checks:z.boolean(),interval_seconds:numeric(30,3600),
 days:numeric(1,30),max_events:numeric(100,50000)
});
export type Preferences=z.infer<typeof preferences>;
const defaults:Preferences={enabled:false,public_checks:false,interval_seconds:120,days:7,max_events:5000};
const controls={node:'https://nodejs.org/robots.txt',python:'https://www.python.org/robots.txt'};
type Control=keyof typeof controls;
type Probe=(target:Control,signal:AbortSignal)=>Promise<number>;
const probe:Probe=(target,signal)=>new Promise((resolve,reject)=>{
 // No account, cookies, request data, redirects or model calls.
 const request=get(controls[target],{agent:false,signal,lookup:publicLookup()},response=>{
  resolve(response.statusCode??0);
  response.destroy();
 });
 request.on('error',reject);
});
const asNumber=(v:unknown)=>Number.isSafeInteger(v)&&(v as number)>=0?v as number:null;
const safe=<T extends string>(v:unknown,allowed:readonly T[])=>allowed.find(k=>k===v)??null;
const day=86400000,beat=10000;
type Config=Preferences&{revision:number};
const marker=z.enum(['502','503','stream','restored']);
const revision=z.int().nonnegative();
const command=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get')}),
 z.strictObject({op:z.literal('export')}),
 z.strictObject({op:z.literal('save'),options:preferences,expected_version:revision}),
 z.strictObject({op:z.literal('mark'),kind:marker}),
 z.strictObject({op:z.literal('clear'),expected_version:revision})
]);
type Row=Record<string,unknown>;
const schema=`
 PRAGMA journal_mode=WAL;
 PRAGMA trusted_schema=OFF;
 CREATE TABLE IF NOT EXISTS settings (
  single INTEGER PRIMARY KEY CHECK(single=1), revision INTEGER, options TEXT, salt TEXT,
  pulse INTEGER DEFAULT 0, checked INTEGER DEFAULT 0, beats INTEGER DEFAULT 0, rss INTEGER DEFAULT 0,
  peak INTEGER DEFAULT 0, observed_ms INTEGER DEFAULT 0, run_ms INTEGER DEFAULT 0, longest_ms INTEGER DEFAULT 0
 );
 CREATE TABLE IF NOT EXISTS samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT NOT NULL,
  site TEXT, request TEXT, kind TEXT, attempt INTEGER, status INTEGER, category TEXT,
  outcome TEXT, duration_ms INTEGER, wait_ms INTEGER, headers_ms INTEGER, first_event_ms INTEGER,
  retry_decision TEXT, retry_after_ms INTEGER
 );
 CREATE INDEX IF NOT EXISTS samples_time ON samples(at);
`;

// Separate, bounded, local data. Do not acquire task or gateway writer locks.
// With monitoring off no file is created and no interval is kept alive.
export class ConnectionMonitor {
 private db?:DatabaseSync;
 private timer?:ReturnType<typeof setInterval>;
 private stopListening?:()=>void;
 private active?:AbortController;
 private lastTick=0;
 private group=new WeakMap<object,string>();
 private salt='';
 private file:string;
 private missed=0;
 constructor(private folder:string,private test:Probe=probe,private now=Date.now){
  this.file=path.join(folder,'connection-monitor.sqlite');
 }
 relocate(folder:string){
  const started=!!this.stopListening;
  this.stop();
  this.folder=folder;
  this.file=path.join(folder,'connection-monitor.sqlite');
  if(started)this.start();
 }
 private open(create=false){
  if(this===monitor)requireCurrentLocation();
  if(this.db)return this.db;
  if(!create&&!existsSync(this.file))return;
  if(create)mkdirSync(this.folder,{recursive:true,mode:0o700});
  const db=new DatabaseSync(this.file,{timeout:5000});
  try{
   db.exec(schema);
   db.prepare('INSERT OR IGNORE INTO settings(single,revision,options,salt) VALUES(1,0,?,?)')
    .run(JSON.stringify(defaults),randomBytes(24).toString('hex'));
   this.salt=String(db.prepare('SELECT salt FROM settings').get()!.salt);
   return this.db=db;
  }catch(e){db.close();throw e}
 }
 config():Config{
  const row=this.open()?.prepare('SELECT revision,options FROM settings WHERE single=1').get();
  return row?{...preferences.parse(JSON.parse(String(row.options))),revision:Number(row.revision)}:{...defaults,revision:0};
 }
 private prune(db:DatabaseSync,c:Preferences){
  db.prepare('DELETE FROM samples WHERE at < ?').run(this.now()-c.days*day);
  db.prepare('DELETE FROM samples WHERE id <= (SELECT max(id) FROM samples)-?').run(c.max_events);
 }
 save(options:Preferences,expected:number){
  const next=preferences.parse(options),db=this.open(true)!;
  db.exec('BEGIN IMMEDIATE');
  try{
   const c=this.config();
   if(c.revision!==expected)fail('监测设置已在另一窗口变化，请刷新后再保存');
   db.prepare(`UPDATE settings SET options=?,revision=revision+1,
    pulse=CASE WHEN ? THEN pulse ELSE 0 END,
    run_ms=CASE WHEN ? THEN run_ms ELSE 0 END,
    checked=CASE WHEN ? THEN checked ELSE 0 END WHERE single=1`)
    .run(JSON.stringify(next),Number(next.enabled),Number(next.enabled),Number(next.enabled&&next.public_checks));
   this.prune(db,next);
   db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e}
  this.active?.abort();
  this.arm(next.enabled);
  if(next.enabled)this.tick();
  return this.config();
 }
 private arm(on:boolean){
  if(!on&&this.timer){clearInterval(this.timer);this.timer=undefined;this.lastTick=0;this.active?.abort()}
  if(on&&!this.timer)this.timer=setInterval(()=>this.tick(),beat).unref();
 }
 private insert(c:Config,source:string,at:number,kind:string,outcome:string,ms:number,status?:number,
                site?:string,request?:string,s?:Sample){
  try{
   const db=this.open();
   if(!db)return;
   const done=db.prepare(`INSERT INTO samples
    (at,source,site,request,kind,attempt,status,category,outcome,duration_ms,wait_ms,headers_ms,first_event_ms,retry_decision,retry_after_ms)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? FROM settings WHERE single=1 AND revision=?`)
    .run(asNumber(at)??this.now(),source,site??null,request??null,kind,asNumber(s?.attempt),asNumber(status),
      knownCategory(s?.category)??null,outcome,asNumber(ms),asNumber(s?.wait_ms),asNumber(s?.headers_ms),
      asNumber(s?.first_event_ms),safe(s?.retry_decision,['eligible','exhausted','forbidden','permanent','unsafe','aborted','rejected']),
      asNumber(s?.retry_after_ms),c.revision);
   if(done.changes)this.prune(db,c);
   return !!done.changes;
  }catch{this.missed++;return false}
 }
 site(provider:string){return createHmac('sha256',this.salt).update(provider).digest('hex').slice(0,12)}
 begin(provider:string,logical:object){
  let c:Config;
  try{c=this.config()}catch{this.missed++;return}
  this.arm(c.enabled);
  if(!c.enabled)return;
  let trace=this.group.get(logical);
  if(!trace)this.group.set(logical,trace=randomUUID().slice(0,12));
  const site=this.site(provider),db=this.db;
  return (s:Sample)=>this.db===db&&this.insert(c,'gateway',s.at,
   safe(s.kind,['models','title','sdk_title','sdk','responses'])??'unknown',
   safe(s.outcome,['complete','failure','aborted','rejected'])??'unknown',s.duration_ms,s.status,site,trace,s);
 }
 start(){
  if(this.stopListening)return;
  this.stopListening=observeAttempts((id,logical)=>this.begin(id,logical));
  this.tick();
 }
 stop(){
  this.arm(false);this.active?.abort();
  this.stopListening?.();this.stopListening=undefined;
  this.db?.close();this.db=undefined;
 }
 tick(){
  try{
   const c=this.config();
   this.arm(c.enabled);
   if(!c.enabled)return;
   const now=this.now(),db=this.db!;
   const previous=Number(db.prepare('SELECT pulse FROM settings').get()?.pulse);
   const gap=this.lastTick&&previous?now-Math.max(previous,this.lastTick):0;
   this.lastTick=now;
   // One shared heartbeat and probe pair, no matter how many desks, CLI
   // sessions and MCP servers are running against this data directory.
   const rss=Math.round(process.memoryUsage.rss()/1048576);
   const elapsed=previous&&now-previous<=beat*2?Math.max(now-previous,0):0;
   const won=db.prepare(`UPDATE settings SET pulse=?,beats=beats+1,rss=?,peak=max(peak,?),
     observed_ms=observed_ms+?,run_ms=CASE WHEN ? THEN run_ms+? ELSE 0 END,
     longest_ms=max(longest_ms,run_ms+?)
     WHERE revision=? AND pulse=? AND (pulse=0 OR pulse<=? OR pulse>?)`)
    .run(now,rss,rss,elapsed,elapsed,elapsed,elapsed,c.revision,previous,now-beat+500,now);
   if(won.changes){
    if(gap>beat*2)this.insert(c,'local',now,'heartbeat','gap',gap);
    this.prune(db,c);
   }
   if(!c.public_checks||this.active)return;
   if(!db.prepare('UPDATE settings SET checked=? WHERE revision=? AND (checked=0 OR checked<=? OR checked>?)')
    .run(now,c.revision,now-c.interval_seconds*1000,now).changes)return;
   const controller=this.active=new AbortController();
   const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]);
   void Promise.all((Object.keys(controls) as Control[]).map(async target=>{
    let code:number|undefined,outcome='error';
    try{code=await this.test(target,signal);outcome=code>=200&&code<400?'complete':'failure'}
    catch{if(signal.aborted)outcome='timeout'}
    if(!controller.signal.aborted)this.insert(c,'control',now,target,outcome,this.now()-now,code);
   })).finally(()=>{if(this.active===controller)this.active=undefined});
  }catch{this.missed++}
 }
 mark(kind:z.infer<typeof marker>){
  const c=this.config();
  if(!c.enabled)fail('请先开启监测');
  if(!this.insert(c,'manual',this.now(),marker.parse(kind),'marked',0))fail('标记未保存，请刷新后核对监测状态');
 }
 clear(expected:number){
  const db=this.open();
  if(!db)return;
  db.exec('BEGIN IMMEDIATE');
  try{
   // Invalidate outstanding requests in all processes before removing rows.
   if(!db.prepare(`UPDATE settings SET revision=revision+1,beats=0,rss=0,peak=0,pulse=0,
     observed_ms=0,run_ms=0,longest_ms=0 WHERE revision=?`)
     .run(expected).changes)fail('监测设置已变化，请刷新后再清空');
   db.exec('DELETE FROM samples; COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e}
  this.missed=0;
  this.lastTick=0;
  this.active?.abort();
 }
 read(exporting=false){
  const config=this.config(),db=this.db;
  if(db&&!config.enabled)this.prune(db,config);
  const pulse=db?.prepare('SELECT pulse,beats,rss,peak,observed_ms,run_ms,longest_ms FROM settings').get();
  const since=this.now()-config.days*day;
  const rows:Row[]=db?.prepare('SELECT * FROM samples WHERE at>=? ORDER BY id DESC LIMIT ?')
    .all(since,exporting?2000:40)??[];
  const counts:Row[]=db?.prepare(`SELECT source,site,CASE WHEN source='control' THEN kind END target,count(*) total,
   count(*) FILTER(WHERE status=502) bad_gateway,count(*) FILTER(WHERE status=503) unavailable,
   count(*) FILTER(WHERE category='stream') streams,count(*) FILTER(WHERE outcome='complete') succeeded,
   count(*) FILTER(WHERE attempt>1 AND outcome='complete') recovered,max(at) latest
   FROM samples WHERE at>=? GROUP BY source,site,target ORDER BY latest DESC`).all(since)??[];
  const total=counts.reduce((n,row)=>n+Number(row.total),0);
  return {config,rows,counts,total,truncated:total>rows.length,pulse:pulse??null,missed:this.missed,at:this.now()};
 }
}

export const monitor=new ConnectionMonitor(dataRoot);
onLocationChange(()=>monitor.relocate(dataRoot));
export function startMonitoring(){
 if(!rehearsal)monitor.start();
 return ()=>monitor.stop();
}

// Workbench only. Site names are resolved on screen, never in the download.
export function localMonitor(input:unknown,providers:string[]){
 if(rehearsal)fail('离线演练不提供连接监测');
 const args=command.parse(input);
 try{
  if(args.op==='export')return monitor.read(true);
  if(args.op==='save')monitor.save(args.options,args.expected_version);
  if(args.op==='mark')monitor.mark(args.kind);
  if(args.op==='clear')monitor.clear(args.expected_version);
  const result=monitor.read();
  const names=Object.fromEntries(providers.map(id=>[monitor.site(id),id]));
  return {...result,names};
 }catch(e){
  if(e instanceof WorkerError)throw e;
  fail('无法访问本机监测记录，请检查数据目录后刷新。任务仍可使用');
 }
}
