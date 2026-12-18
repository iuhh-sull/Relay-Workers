import {z} from 'zod';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {once,store,transaction,type Store} from '../storage/database.js';
import {computeProfile,cpu,memory,totals} from '../config/compute.js';
import type {ComputeInput} from '../../shared/compute.js';

const fields={memory_gib:memory,loopback:z.boolean(),cpu_percent:cpu.optional(),
 cpu_auto:z.boolean().optional(),limits:totals.optional()};
const policy=z.strictObject({version:z.int().nonnegative(),...fields});
const request=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get')}),
 z.strictObject({op:z.literal('save'),operation_id:z.uuid(),expected_version:z.int().nonnegative(),...fields,confirmed:z.literal(true)})
]);
// Keep v1 readable by the old installation. It only accepts 2/4/8 GiB.
const key='sandbox:resources:v2',legacy='sandbox:resources:v1';
export function sandboxSettings(s:Store=store()){
 const row=s.db.prepare('SELECT key,value FROM meta WHERE key IN (?,?) ORDER BY key DESC LIMIT 1').get(key,legacy);
 const current=policy.parse(row?s.vault.open(String(row.key),row.value):{version:0,memory_gib:2,loopback:false});
 const light=current.memory_gib===2;
 return {...current,tasks_max:light?128:512,nofile:light?512:4096};
}

export function taskCompute(input?:ComputeInput,s:Store=store()){
 const {memory_gib,cpu_percent=200,cpu_auto}=sandboxSettings(s);
 return computeProfile(input,{memory_gib,cpu_percent,cpu_auto});
}

export function localSandbox(input:unknown){
 const q=request.parse(input);
 if(rehearsal)fail('本地演练不启动隔离环境');
 if(q.op==='get')return sandboxSettings();
 return transaction(s=>once(s,'desk:sandbox',q.operation_id,q,()=>{
  const {tasks_max,nofile,...prior}=sandboxSettings(s);
  if(q.expected_version!==prior.version)fail('沙箱配置已变化，请重新核对');
  const {op,operation_id,expected_version,confirmed,...edits}=q;
  const next=policy.parse({...prior,...edits,version:prior.version+1});
  s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,next));
  return sandboxSettings(s);
 }));
}
