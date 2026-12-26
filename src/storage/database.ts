import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {fail} from '../core/errors.js';
import {state,dataRoot,requireCurrentLocation,onLocationChange} from '../config/paths.js';
import {keyFingerprint,localKey,Vault} from './crypto.js';

const schema=`
CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE tasks(
 id TEXT PRIMARY KEY, phase TEXT NOT NULL, updated INTEGER NOT NULL,
 seq INTEGER NOT NULL, write_event INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX recent ON tasks(updated DESC,id);
CREATE TABLE events(
 job TEXT REFERENCES tasks(id),seq INTEGER,kind TEXT NOT NULL,at INTEGER NOT NULL,
 phase TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(job,seq)
);
CREATE TABLE outbox(job TEXT PRIMARY KEY REFERENCES tasks(id),since INTEGER NOT NULL);
CREATE TABLE messages(
 job TEXT REFERENCES tasks(id),id TEXT,position INTEGER NOT NULL,body TEXT NOT NULL,
 PRIMARY KEY(job,id)
);
CREATE INDEX fifo ON messages(job,position);
CREATE TABLE operations(
 scope TEXT,op TEXT,fingerprint TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(scope,op)
);
CREATE TABLE checkpoints(
 job TEXT REFERENCES tasks(id),id TEXT,seq INTEGER NOT NULL,created INTEGER NOT NULL,
 sha256 TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(job,id),UNIQUE(job,seq)
);
CREATE TABLE screens(
 job TEXT PRIMARY KEY REFERENCES tasks(id),generation INTEGER NOT NULL,seq INTEGER NOT NULL,body TEXT NOT NULL
);
CREATE TABLE leases(
 job TEXT PRIMARY KEY REFERENCES tasks(id),pool TEXT NOT NULL,pid INTEGER NOT NULL,ticket TEXT NOT NULL
);
CREATE TABLE memories(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,updated INTEGER NOT NULL,expires INTEGER,
 pinned INTEGER NOT NULL,disabled INTEGER NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL
);
CREATE INDEX memory_recent ON memories(scope,pinned DESC,updated DESC);
CREATE INDEX memory_expiry ON memories(scope,expires);
CREATE TABLE terms(
 term TEXT,id TEXT REFERENCES memories(id) ON DELETE CASCADE,PRIMARY KEY(term,id)
) WITHOUT ROWID;
CREATE INDEX by_memory ON terms(id);
PRAGMA user_version=1;
`;

// V1 is the first development database, unrelated to the read-only 1.x file format.
const migration2=`
CREATE TABLE deliveries(
 id TEXT PRIMARY KEY,job TEXT NOT NULL REFERENCES tasks(id),message_id TEXT NOT NULL,
 generation INTEGER NOT NULL,pid INTEGER NOT NULL,seq INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('claimed','accepted','rejected','uncertain'))
);
CREATE UNIQUE INDEX one_delivery ON deliveries(job) WHERE state IN ('claimed','uncertain');
CREATE INDEX delivery_owner ON deliveries(pid) WHERE state='claimed';
CREATE TABLE facts(
 serial INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,job TEXT NOT NULL,seq INTEGER NOT NULL,
 kind TEXT NOT NULL,generation INTEGER NOT NULL,body TEXT NOT NULL,
 FOREIGN KEY(job,seq) REFERENCES events(job,seq)
);
CREATE INDEX fact_stream ON facts(job,serial);
CREATE INDEX fact_lookup ON facts(job,kind,serial);
CREATE INDEX task_phase ON tasks(phase);
CREATE INDEX held_slots ON leases(pool);
PRAGMA user_version=2;
`;

export type Store={db:DatabaseSync,vault:Vault};
let instance:Store|undefined;
// Optional scan caches must not initialize a database during a standalone preview.
export const openStore=()=>instance;
let fingerprint:string|undefined;
function checkKey(){
 if(fingerprint!==keyFingerprint(state))fail('数据密钥已更换，禁止写入');
}

// Concurrent first opens may fail the journal-mode upgrade immediately,
// before SQLite invokes the busy handler. Only retry this idempotent
// pragma, never the schema, key creation or a caller's transaction.
function enableWal(db:DatabaseSync){
 const deadline=performance.now()+5000;
 for(let delay=4;;delay=Math.min(delay*2,80)){
  try{
   if(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode!=='wal')fail('任务数据库无法启用 WAL');
   return;
  }catch(error){
   const sqlite=error as {code?:string,errcode?:number};
   const remaining=deadline-performance.now();
   // Include extended SQLITE_BUSY codes such as BUSY_RECOVERY (261).
   if(sqlite.code!=='ERR_SQLITE_ERROR'||((sqlite.errcode??0)&0xff)!==5||remaining<=0)throw error;
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(delay,remaining));
  }
 }
}

export function store():Store {
 if(instance)return instance;
 fs.mkdirSync(state,{recursive:true,mode:0o700});
 requireCurrentLocation();
 const file=path.join(dataRoot,'relay.sqlite');
 const db=new DatabaseSync(file);
 let vault:Vault|undefined;
 try{
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
  enableWal(db);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
  const readVersion=()=>{
   const v=db.prepare('PRAGMA user_version').get()?.user_version;
   if(v!==0&&v!==1&&v!==2)fail('任务数据库版本不兼容');
   return v;
  };
  // Opening an existing key can start a Windows process. Keep that wait
  // outside the writer lock. Only the first writer may create a key.
  let initial=readVersion();
  if(!initial){
   db.exec('BEGIN IMMEDIATE');
   requireCurrentLocation();
   // Another writer may have completed initialization while we waited.
   initial=readVersion();
   if(initial)db.exec('ROLLBACK');
  }
  let before:string|undefined;
  if(initial){
   before=keyFingerprint(state);
   vault=new Vault(localKey(state,false));
   db.exec('BEGIN IMMEDIATE');
   requireCurrentLocation();
  }
  const version=readVersion();
  if(version<initial)fail('任务数据库版本不兼容');
  if(!version)db.exec(schema);
  vault??=new Vault(localKey(state,!version));
  const current=keyFingerprint(state);
  if(before&&before!==current)fail('数据密钥已更换，禁止写入');
  if(!version)db.prepare("INSERT INTO meta VALUES ('key',?)").run(vault.digest('relay-v2'));
  if(db.prepare("SELECT value FROM meta WHERE key='key'").get()?.value!==vault.digest('relay-v2'))
   fail('数据密钥不匹配，存储已锁定');
  if(version<2)db.exec(migration2);
  // Existing v2 databases keep their schema version. Looking up the latest
  // receipt must not walk every progress event of a long-running task.
  db.exec('CREATE INDEX IF NOT EXISTS event_by_kind ON events(job,kind,seq)');
  db.exec('CREATE INDEX IF NOT EXISTS receipt_by_message ON deliveries(job,message_id,seq)');
  // A task owns its notes. Erasing either endpoint removes the directed
  // message. AUTOINCREMENT keeps issued cursors valid after erasure.
  db.exec(`CREATE TABLE IF NOT EXISTS project_notes(
   cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
   channel TEXT NOT NULL, sender TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
   recipient TEXT REFERENCES tasks(id) ON DELETE CASCADE, body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS project_notes_page ON project_notes(channel,cursor)`);
  // Filing a conversation must not change its execution cursor or idle clock.
  // Keep the id after erasure so a delayed retry cannot recreate that task.
  db.exec(`CREATE TABLE IF NOT EXISTS desk_history(
   job TEXT PRIMARY KEY, bucket TEXT NOT NULL CHECK(bucket IN ('main','archive','trash','purged')),
   version INTEGER NOT NULL UNIQUE, cleanup INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS desk_bucket ON desk_history(bucket,version DESC)`);
  db.exec('COMMIT');
  fingerprint=current;
  return instance={db,vault};
 }catch(error){vault?.destroy();db.close();throw error}
}

onLocationChange(closeStorage);
const cleanup=new Set<()=>void>();
export function onStorageClose(fn:()=>void){cleanup.add(fn)}
export function closeStorage(){
 for(const release of cleanup)release();
 if(!instance)return;
 instance.db.close();
 instance.vault.destroy();
 instance=undefined;fingerprint=undefined;
}

export function transaction<T>(fn:(s:Store)=>T):T {
 const s=store();
 s.db.exec('BEGIN IMMEDIATE');
 try{
  requireCurrentLocation();
  checkKey();
  const result=fn(s);
  s.db.exec('COMMIT');
  return result;
 }catch(error){
  if(s.db.isTransaction)s.db.exec('ROLLBACK');
  throw error;
 }
}

// Reads never reserve a new operation. A caller replaying a write must also
// supply its payload so that an operation cannot be reused for different work.
export function operationResult<T>(s:Store,scope:string,operation:string,payload?:unknown):T|undefined {
 if(typeof operation!=='string'||!operation.trim()||operation.length>256)fail('操作编号无效');
 const {db,vault}=s;
 const op=vault.digest('op:'+operation);
 const previous=db.prepare('SELECT * FROM operations WHERE scope=? AND op=?').get(scope,op);
 if(!previous)return;
 if(payload!==undefined&&previous.fingerprint!==vault.digest(JSON.stringify(payload)))fail('相同操作编号的内容不一致');
 return vault.open<T>('op:'+scope+':'+op,previous.result);
}

export function once<T>(s:Store,scope:string,operation:string|undefined,payload:unknown,fn:()=>T):T {
 if(operation===undefined)return fn();
 const previous=operationResult<T>(s,scope,operation,payload);
 if(previous!==undefined)return previous;
 const {db,vault}=s;
 const op=vault.digest('op:'+operation);
 const fingerprint=vault.digest(JSON.stringify(payload));
 const label='op:'+scope+':'+op;
 const result=fn();
 db.prepare('INSERT INTO operations VALUES (?,?,?,?)').run(scope,op,fingerprint,vault.seal(label,result));
 return result;
}
