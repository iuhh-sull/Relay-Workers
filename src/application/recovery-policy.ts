import {z} from 'zod';
import {fail} from '../core/errors.js';
import {store,transaction,type Store} from '../storage/database.js';

const key='recovery:policy:v1';
const schema=z.strictObject({
 version:z.int().nonnegative(),mode:z.enum(['manual','safe','autonomous']),
 reconnect:z.boolean(),same_site:z.boolean(),reconcile:z.boolean(),save_copy:z.boolean(),resume:z.boolean()
});
const request=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get')}),
 schema.omit({version:true}).partial().extend({op:z.literal('save'),expected_version:z.int().nonnegative().optional()})
]);
export type RecoveryPolicy=z.infer<typeof schema>;
function defaults(mode:RecoveryPolicy['mode']):RecoveryPolicy{
 const enabled=mode!=='manual';
 return {version:0,mode,reconnect:enabled,same_site:enabled,reconcile:enabled,save_copy:true,resume:enabled};
}

export function recoveryPolicy(s:Store=store()):RecoveryPolicy{
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
 return row?schema.parse(s.vault.open(key,row.value)):defaults('autonomous');
}
export function localRecoveryPolicy(input:unknown){
 const q=request.parse(input);
 if(q.op==='get')return recoveryPolicy();
 return transaction(s=>{
  const prior=recoveryPolicy(s);
  const {op,expected_version,...changes}=q;
  if(expected_version!==undefined&&expected_version!==prior.version)fail('恢复策略已更新，请刷新');
  const base=changes.mode&&changes.mode!==prior.mode?defaults(changes.mode):prior;
  const next=schema.parse({...base,...changes,version:prior.version+1});
  s.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key,s.vault.seal(key,next));
  if(!automaticRecovery(next))s.db.prepare("DELETE FROM meta WHERE key GLOB 'auto:recover:*'").run();
  return next;
 });
}

export function automaticRecovery(policy:RecoveryPolicy){
 return policy.mode!=='manual'&&policy.reconnect&&policy.same_site&&policy.resume;
}
