import {z} from 'zod';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {once,store,transaction,type Store} from '../storage/database.js';

const memory=z.union([z.literal(2),z.literal(4),z.literal(8)]);
const policy=z.strictObject({version:z.int().nonnegative(),memory_gib:memory,loopback:z.boolean()});
const request=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get')}),
 z.strictObject({op:z.literal('save'),operation_id:z.uuid(),expected_version:z.int().nonnegative(),
  memory_gib:memory,loopback:z.boolean(),confirmed:z.literal(true)})
]);
const key='sandbox:resources:v1';

export function sandboxSettings(s:Store=store()){
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
 const current=policy.parse(row?s.vault.open(key,row.value):{version:0,memory_gib:2,loopback:false});
 const light=current.memory_gib===2;
 return {...current,tasks_max:light?128:512,nofile:light?512:4096};
}

// Only the authenticated local desk may set defaults for future launches.
// Changing this record never changes an already running command or sandbox.
export function localSandbox(input:unknown){
 const q=request.parse(input);
 if(rehearsal)fail('本地演练不启动隔离环境');
 if(q.op==='get')return sandboxSettings();
 return transaction(s=>once(s,'desk:sandbox',q.operation_id,q,()=>{
  const prior=sandboxSettings(s);
  if(q.expected_version!==prior.version)fail('沙箱配置已变化，请重新核对');
  const next=policy.parse({version:prior.version+1,memory_gib:q.memory_gib,loopback:q.loopback});
  s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,next));
  return sandboxSettings(s);
 }));
}
