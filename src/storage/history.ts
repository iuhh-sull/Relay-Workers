import type {Store} from './database.js';

export type Bucket='main'|'archive'|'trash';
export type RecordState={bucket:Bucket|'purged',record_version:number};

export function recordState(s:Store,id:string):RecordState {
 const row=s.db.prepare('SELECT bucket,version FROM desk_history WHERE job=?').get(id);
 return {bucket:(row?.bucket??'main') as RecordState['bucket'],record_version:Number(row?.version??0)};
}
export function purged(s:Store,id:string){
 return !!s.db.prepare("SELECT 1 FROM desk_history WHERE job=? AND bucket='purged'").get(id);
}
export function historyVersion(s:Store){
 return Number(s.db.prepare('SELECT max(version) AS n FROM desk_history').get()?.n??0);
}
// Always called under BEGIN IMMEDIATE. Even a move back to the main list
// gets a fresh version, invalidating stale menus and delete confirmations.
export function fileRecord(s:Store,id:string,bucket:RecordState['bucket'],cleanup=false){
 const version=historyVersion(s)+1;
 s.db.prepare('INSERT OR REPLACE INTO desk_history(job,bucket,version,cleanup) VALUES(?,?,?,?)')
  .run(id,bucket,version,Number(cleanup));
 return {job_id:id,bucket,record_version:version,cleanup};
}
