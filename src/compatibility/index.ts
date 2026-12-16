import {fail,clean} from '../policy.js';
import {store,transaction,type Store} from '../storage/database.js';
import {UUID} from '../sessions/events.js';
import {inspect} from './validate.js';
import {digest,json} from './source.js';

type Header=ReturnType<typeof inspect>['header'];
const prefix='legacy-v1:';
function printSummary(header:Header){
 const {archive,index,jobs,providers,roles}=header;
 return {archive,config_sha256:index.find(f=>f.name==='profiles.json')!.sha256,files:index.length,bytes:index.reduce((n,f)=>n+f.bytes,0),jobs,providers,roles,
  read_only:true,activated:false,executed:false};
}
function value<T>(s:Store,label:string){
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(label);
 if(!row)fail('旧版归档不存在或不完整');
 return s.vault.open<T>(label,row.value);
}
// Hash the decrypted bytes again, including settings, task bodies and manifests.
// No archive record is an active task, an approval or an executable command.
function verify(s:Store,archive:string,job?:string){
 const label=prefix+archive;
 const header=value<Header>(s,label);
 if(header.format!==1||header.archive!==archive||digest(JSON.stringify(header.index))!==archive)
  fail('归档清单不符');
 let detail;
 for(const [i,file] of header.index.entries()){
  const data=Buffer.from(value<string>(s,label+':'+i),'base64');
  if(data.length!==file.bytes||digest(data)!==file.sha256)fail('归档文件校验失败');
  if(job&&file.name==='jobs/'+job+'/task.json'){
   const r=json(data);
   detail={id:job,phase:r.status,created:r.created,updated:r.updated,provider:r.provider,model:clean(r.model),
    task:clean(r.job.task),answer:clean(String(r.result?.answer??r.summary??'')),partial:!!r.result?.partial,
    evidence_verified:false};
  }
 }
 if(job&&!detail)fail('未找到对应的历史任务');
 return {...printSummary(header),integrity_checked:true,detail};
}

export function legacyArchive(args:string[]){
 const [op,input,id]=args;
 if(op==='list'&&args.length===1){
  const s=store();
  const archives=s.db.prepare("SELECT key FROM meta WHERE key GLOB 'legacy-v1:*' AND length(key)=74 ORDER BY key")
   .all().map(row=>String(row.key).slice(prefix.length)).filter(id=>/^[a-f0-9]{64}$/.test(id));
  return {archives,read_only:true};
 }
 if(op==='show'&&args.length===3&&UUID.test(id)&&/^[a-f0-9]{64}$/.test(input))return verify(store(),input,id);
 if(op==='verify'&&args.length===2&&/^[a-f0-9]{64}$/.test(input))return verify(store(),input);
 if(args.length!==2||!['inspect','import'].includes(op))fail('请指定旧版导出目录或归档编号及操作');
 const {files,header}=inspect(input);
 if(op==='inspect')return {...printSummary(header),imported:false};
 const {archive,index}=header;
 return transaction(s=>{
  const label=prefix+archive;
  const exists=!!s.db.prepare('SELECT 1 FROM meta WHERE key=?').get(label);
  if(!exists){
   const insert=s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)');
   for(const [i,file] of index.entries()){
    const key=label+':'+i;
    insert.run(key,s.vault.seal(key,files.get(file.name)!.toString('base64')));
   }
   insert.run(label,s.vault.seal(label,header));
  }
  return {...verify(s,archive),imported:true,reused:exists};
 });
}
