import {createHash} from 'node:crypto';
import {load} from 'js-yaml';
import {z} from 'zod';
import {current} from '../config/records.js';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {checkText} from '../permissions/material.js';
import type {RecordJob} from '../state.js';

// Portable documents have no path, executable, site or permission fields.
// Local delivery choices are deliberately outside this schema.
const item=z.strictObject({enabled:z.boolean(),text:z.string().max(32768)});
export const portableSchema=z.strictObject({
 schema:z.literal('relay-instructions/1'),agents:item,skills:z.array(item).max(32)
});
export type Portable=z.infer<typeof portableSchema>;
export type Preferences={documents:Portable,sites:{provider:string,destination:string}[]};
export type Selection={agents:boolean,skills:string[]};
type Frozen={version:number,agents?:string,skills:{id:string,text:string,sha256:string}[]};
export const emptyProfile=():Portable=>({schema:'relay-instructions/1',agents:{enabled:false,text:''},skills:[]});
export function readProfile(assistant='default'){
 return current<Preferences>('instruction_profile',assistant,{documents:emptyProfile(),sites:[]});
}
function markdown(text:string){
 if(!text.trim()||Buffer.byteLength(text)>32768||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text)||Buffer.from(text).toString('utf8')!==text)
  fail('说明须为非空 UTF-8 Markdown，每份不超过 32 KiB');
 return checkText(text);
}
export function nativeSkill(text:string){
 const header=/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown(text));
 if(!header||!text.slice(header[0].length).trim())fail('SKILL.md 缺少 YAML 文件头或技能正文');
 let data:unknown;
 try{
  data=load(header[1],{maxAliases:0,maxDepth:20});
 }catch{fail('SKILL.md 的 YAML 文件头无效，请核对 name 和 description')}
 const parsed=z.object({
  name:z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description:z.string().trim().min(1).max(1024).regex(/^[^\r\n]+$/)
 }).safeParse(data);
 if(!parsed.success)fail('技能需要英文小写、数字或短横线组成的 name 和一行 description');
 return {id:parsed.data.name,text,sha256:createHash('sha256').update(text).digest('hex')};
}
export function validateProfile(value:unknown){
 const documents=portableSchema.parse(value);
 const {agents,skills}=documents;
 if(agents.text||agents.enabled)markdown(agents.text);
 if(skills.reduce((n,item)=>n+Buffer.byteLength(item.text),0)>65536)fail('技能合计最多 64 KiB，请减少技能或精简说明');
 const ids=skills.map(({text})=>nativeSkill(text).id);
 if(new Set(ids).size!==ids.length)fail('技能名称重复，请修改 name 或移除重复技能');
 return {documents,ids};
}
export function selectProfile(documents:Portable,version:number,selection?:Selection){
 const {ids}=validateProfile(documents);
 const skills=selection?.skills??ids.filter((_,i)=>documents.skills[i].enabled);
 if(new Set(skills).size!==skills.length||skills.some(id=>!ids.includes(id)))fail('所选技能已变化，请刷新');
 const agents=(selection?.agents??documents.agents.enabled)?documents.agents.text:undefined;
 if(agents==='')fail('请先添加 AGENTS.md');
 const frozen:Frozen={version,agents,skills:skills.map(id=>nativeSkill(documents.skills[ids.indexOf(id)].text))};
 return agents||skills.length?frozen:undefined;
}
// Freeze the chosen content in the encrypted task. Editing a default later
// cannot change an existing approval or affect a sibling process.
export function profileFor(r:RecordJob,selection?:Selection){
 if(rehearsal||r.backend!=='codex'||r.job.fallback||r.from)return;
 const {data,version}=readProfile(r.assistant_id);
 if(!data.sites.some(s=>s.provider===r.provider&&s.destination===r.context?.destination))return;
 return selectProfile(data.documents,version,selection);
}
export function nativeProfileSkills(r:RecordJob):readonly Frozen['skills'][number][]{
 return (r.context?.instructionProfile as Frozen|undefined)?.skills??[];
}
export function profileSummary(r:RecordJob){
 const p=r.context?.instructionProfile as Frozen|undefined;
 return p&&{version:p.version,agents:!!p.agents,skills:p.skills.map(s=>s.id)};
}
export {profileText} from './profile-text.js';
