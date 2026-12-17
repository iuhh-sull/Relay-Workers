import {z} from 'zod';
import {assistantId,change,current} from '../config/records.js';
import {destination} from '../config/site-access.js';
import {config,fail} from '../task-policy.js';
import {rehearsal} from '../core/variant.js';
import {emptyProfile,portableSchema,readProfile,validateProfile,type Preferences} from '../extensions/instruction-profile.js';

const site=z.strictObject({provider:z.string(),destination:z.string().regex(/^[a-f0-9]{64}$/)});
const request=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get'),assistant_id:assistantId}),
 z.strictObject({op:z.literal('preview'),documents:portableSchema}),
 z.strictObject({op:z.literal('save'),assistant_id:assistantId,documents:portableSchema,sites:z.array(site).max(128),
  expectedVersion:z.int().nonnegative(),operationId:z.uuid()})
]);
export function localInstructionProfile(input:unknown){
 if(rehearsal)fail('本机演练不加载助手说明');
 const q=request.parse(input);
 if(q.op==='preview')return validateProfile(q.documents);
 const id=q.assistant_id;
 if(id!=='default'&&!current('config',id,{}).version)fail('未找到助手');
 const available=Object.entries(config.providers).filter(([,p])=>p.backend==='codex')
  .map(([provider,p])=>({provider,destination:destination(p),host:new URL(p.baseURL).host}));
 if(q.op==='get'){
  const {version,data:{documents,sites}}=readProfile(id);
  return {assistant_id:id,version,available,sites,...validateProfile(documents)};
 }
 return change<Preferences,{version:number}>('instruction_profile',q,{documents:emptyProfile(),sites:[]},true,prior=>{
  const {documents}=validateProfile(q.documents);
  if(new Set(q.sites.map(s=>s.provider)).size!==q.sites.length||q.sites.some(s=>!available.some(a=>
    s.provider===a.provider&&s.destination===a.destination)))fail('站点已变化，请刷新后重新选择');
  return {data:{documents,sites:q.sites},result:{version:prior.version+1}};
 });
}
