import {createHash} from 'node:crypto';
import type {Box} from '../box.js';
import type {RecordJob} from '../state.js';
import {operationResult,store} from '../storage/database.js';
import {inventory} from '../permissions/live-tools.js';

type Args={execution_id:string,argv:string[],seconds:number,cwd?:string};
type Decision='allow'|'prompt'|'forbidden';
export type Review=Args&{kind:'command',digest:string,decision:Decision,matched:boolean,failed?:boolean,policy_version?:number,expires?:number};
export const commandDigest=(s:string)=>createHash('sha256').update(s).digest('hex');
export const reviewScope=(job:string)=>'command:'+job;
export type Choice={execution_id:string,allow:boolean,version:number,operation_id:string,prefix_length?:number};

// Build the .rules entry from the command held by the task. A browser
// may select the number of arguments, never supply a different command.
export function rememberPrefix(previous:string|undefined,review:Review,length:number){
 const args=review.argv.slice(0,length);
 if(review.matched||review.decision!=='prompt'||length<1||args.length!==length||
    args.some(v=>!v||/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(v)))
  throw Error('该前缀不可保存');
 const rule='prefix_rule(pattern='+JSON.stringify(args)+', decision="allow")';
 const next=previous?previous+'\n'+rule:rule;
 if(Buffer.byteLength(next)>32768)throw Error('本单规则已满');
 return next;
}

export async function inspectCommand(r:RecordJob,box:Pick<Box,'ask'>,event:Args,version?:number):Promise<Review>{
 const {execution_id,argv,seconds,cwd}=event;
 if(cwd!==undefined&&(typeof cwd!=='string'||cwd.length>200||cwd.split('/').some(p=>!p||p==='.'||p==='..'||p.includes('\\')||p.includes('\0'))))
  throw Error('隔离命令目录无效，未执行');
 if(!(inventory(r)?.structured??r.job.command_review)||!/^[a-f0-9]{32}$/.test(execution_id)||!Number.isInteger(seconds)||seconds<0||seconds>604800||
    !Array.isArray(argv)||!argv.length||argv.length>256||!argv.every(s=>typeof s==='string'&&!s.includes('\0'))||
    !argv[0].trim()||argv.reduce((n,s)=>n+Buffer.byteLength(s)+1,0)>32768)
  throw Error('隔离命令的参数回执无效，未执行');
 const rules:string=r.context?.commandRules??'# No automatic approvals';
 const digest=commandDigest(JSON.stringify([r.id,r.revision,r.generation??0,execution_id,argv,seconds,...(cwd?[cwd]:[]),commandDigest(rules)]));
 const base={kind:'command' as const,execution_id,argv,seconds,...(cwd?{cwd}:{}),digest,policy_version:version};
 try{
  const check=await box.ask({op:'execpolicy',rules,argv});
  if(typeof check?.matched==='boolean'&&(check.decision==='prompt'||
     check.matched&&['allow','forbidden'].includes(check.decision)))
   return {...base,decision:check.decision,matched:check.matched};
 }catch{/* Unavailable or invalid rules deny this call only. */}
 return {...base,decision:'forbidden',matched:false,failed:true};
}

export function choice(job:string,review:Review){
 return operationResult<Choice>(store(),reviewScope(job),review.digest);
}
