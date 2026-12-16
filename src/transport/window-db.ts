import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// On a brand-new database, competing PRAGMA journal_mode=WAL upgrades can
// return SQLITE_BUSY immediately, even with busy_timeout set. Retry only
// idempotent initialization, never a caller's transaction or network attempt.
export function openGatewayDatabase(folder:string,schema:string){
 mkdirSync(folder,{recursive:true,mode:0o700});
 const file=path.join(folder,'gateway-v2.sqlite');
 const deadline=performance.now()+5000;
 for(let delay=4;;delay=Math.min(delay*2,80)){
  const db=new DatabaseSync(file,{timeout:Math.max(1,Math.ceil(deadline-performance.now()))});
  try{
   db.exec('PRAGMA trusted_schema=OFF');
   if(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode!=='wal')
    throw Error('无法为站点统计启用 WAL');
   db.exec(schema);
   db.exec('PRAGMA busy_timeout=5000');
   return db;
  }catch(error){
   db.close();
   const sqlite=error as {code?:string,errcode?:number};
   const remaining=deadline-performance.now();
   if(sqlite.code!=='ERR_SQLITE_ERROR'||sqlite.errcode!==5||remaining<=0)throw error;
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(delay,remaining));
  }
 }
}
