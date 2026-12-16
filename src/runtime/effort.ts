import {checkEffort,nativePersistent,nativeUltra,validEffort} from '../providers/effort.js';
import {fail} from '../policy.js';
import type {RecordJob} from '../state.js';

export type EffortChoice={effort:string,revision:number,generation:number,operation:string};

export function confirmEffort(r:RecordJob,choice:EffortChoice,wire:unknown,levels:string[]=[],body?:unknown){
 const {effort,revision,generation,operation}=choice;
 if(!validEffort(effort)||effort==='disabled'||!operation||r.backend!=='codex'||
    revision!==r.revision||generation!==(r.generation??0)||r.retry||
    !['awaiting_confirmation','answered'].includes(r.status)||r.result?.partial||
    r.context?.terminal?.uncertain||r.context?.terminal?.pending?.length||
    ['running','uncertain'].includes(r.context?.compact?.state))
  fail('任务状态已变化，无法修改档位');
 const live=r.status==='answered';
 if(live){
  if(effort!==wire&&!nativePersistent(effort,wire)&&!nativeUltra(effort,body))fail('下一轮未使用本人选定的档位，已保留原设置');
  checkEffort(effort,wire,levels,false,body);
 }
 const before=r.job.effort;
 const proof={type:'effort',operation,previous:before,effort,revision,generation,at:Date.now(),live};
 r.job={...r.job,effort};
 const c=r.context??={},snapshot=c.configSnapshot??{};
 c.effortChange=proof;
 c.configSnapshot={...snapshot,effort,sources:{...snapshot.sources,model_reasoning_effort:'session'}};
 delete c.prepared;
 if(!live)r.revision++;
 return proof
}
