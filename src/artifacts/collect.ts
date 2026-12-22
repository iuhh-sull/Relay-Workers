import {contentHash} from '../permissions/file-content.js';
import {fail,safeName,type Files} from '../task-policy.js';

type Ask=(request:Record<string,unknown>)=>Promise<any>;
const cache=/(^|\/)(?:__pycache__|node_modules|\.pytest_cache|\.git|\.cache|\.venv)(?:\/|$)|\.(?:pyc|o|a|so)$/;
const alias=(name:string)=>name.normalize('NFC').toLowerCase();

// Do not let one non-exportable item prevent the user from receiving other
// work. Incomplete listings are never proof of deletion or a complete snapshot.
export async function collectCopy(ask:Ask,originals:ReadonlySet<string>=new Set(),baseline?:Files,checkpointId?:string):Promise<Files>{
 const files:Files=new Map(),seen=new Set<string>();
 const expanded=!!baseline;
 const {files:entries,omitted=0,unchanged}=await ask(expanded?
  {op:'list',expanded:true,...(checkpointId?{checkpoint_id:checkpointId}:{})}:{op:'list'});
 if(!Array.isArray(entries)||entries.length>(expanded?22500:2500)||!Number.isSafeInteger(omitted)||omitted<0)
  fail('产物清单不完整');
 const excluded={restricted:omitted,limits:0,unreadable:0};
 // Only interim snapshots may reuse a bridge-observed staging identity.
 // Older bridges omit this list. Final exports always verify content hashes.
 const reusable=new Set<number>(checkpointId&&Array.isArray(unchanged)&&unchanged.length<=entries.length&&
  unchanged.every(i=>Number.isSafeInteger(i)&&i>=0&&i<entries.length)?unchanged:[]);
 const reserved=new Map([...originals].map(name=>[alias(name),name]));
 const list:Array<[string,number,boolean]>=[];
 for(const [i,entry] of entries.entries()){
  if(!Array.isArray(entry)||entry.length!==2)fail('产物清单不完整');
  const [name,size]=entry;
  if(typeof name!=='string'||!Number.isSafeInteger(size)||size<0)fail('无效文件信息');
  if(!originals.has(name)&&cache.test(name))continue;
  try{safeName(name)}catch{excluded.restricted++;continue}
  const key=alias(name);
  if(seen.has(key)||reserved.has(key)&&reserved.get(key)!==name){excluded.restricted++;continue}
  seen.add(key);
  list.push([name,size,reusable.has(i)]);
 }
 // Keep the selected files first when an environment produced many extras.
 list.sort(([a],[b])=>Number(originals.has(b))-Number(originals.has(a)));
 let total=0,outputs=0;
 for(const [name,size,unchanged] of list){
  const before=baseline?.get(name);
  if(before?.length===size){
   if(unchanged){
    files.set(name,before);
    continue;
   }
   const proof=await ask({op:'digest',name,size});
   if(proof?.unavailable){excluded.unreadable++;continue}
   if(proof?.sha256===contentHash(before)){
    files.set(name,before);
    continue;
   }
  }
  // Preserve an original Python extension only on an exact baseline
  // match. Never publish a new or modified native module back to Windows.
  if(/\.pyd$/i.test(name)){excluded.restricted++;continue}
  if(size>33554432||total+size>67108864||outputs>=500){excluded.limits++;continue}
  const res=await ask({op:'get',name});
  if(res?.unavailable===true){excluded.unreadable++;continue}
  if(typeof res?.data!=='string')fail('未收到产物内容');
  const b=Buffer.from(res.data,'base64');
  if(b.length!==size){excluded.unreadable++;continue}
  if(b.subarray(0,4).toString('hex')==='7f454c46'||b.subarray(0,2).toString()==='MZ'){
   excluded.restricted++;continue
  }
  total+=size;outputs++;
  files.set(name,b);
 }
 if(baseline&&!Object.values(excluded).some(Boolean)){
  let deleted=0;
  for(const name of baseline.keys())if(!files.has(name))deleted++;
  if(outputs+deleted>500)excluded.limits+=deleted;
 }
 if(Object.values(excluded).some(Boolean))files.excluded=excluded;
 return files;
}
