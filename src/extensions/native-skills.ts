import {type Content,smallContent} from '../permissions/file-content.js';
import type {RecordJob} from '../state.js';
import {checkExtensions} from '../permissions/active.js';
import {nativeProfileSkills,nativeSkill} from './instruction-profile.js';
import type {Receipt} from './runtime.js';

type Skill=ReturnType<typeof nativeSkill>;

/** Only verified project instruction receipts and frozen assistant choices
 * may populate the private CLI home. Never scan a checkout for skills. */
export function nativeTaskSkills(r:RecordJob,files:ReadonlyMap<string,Content>){
 const chosen=new Map<string,Skill>();
 for(const frozen of nativeProfileSkills(r)){
  const item=nativeSkill(frozen.text);
  if(item.id!==frozen.id||item.sha256!==frozen.sha256||chosen.has(item.id))
   throw Error('助手技能快照与已确认的内容不符，请重新核对任务');
  chosen.set(item.id,item);
 }
 const notes=r.context?.extensions;
 const receipts:readonly Receipt[]=notes?.receipts??[];
 if(receipts.length)checkExtensions(r);
 let count=0;
 for(const [index,receipt] of receipts.entries()){
  const path=notes?.resources?.[index];
  if(receipt.kind!=='skill'||!path||!/(^|\/)SKILL\.md$/i.test(path))continue;
  const entry=files.get(path);
  const bytes=entry&&smallContent(entry,32768);
  if(!bytes)throw Error('已确认的技能副本缺失，请重新核对任务');
  let item:Skill;
  // Older instruction manifests allow ordinary Markdown without CLI
  // frontmatter. They remain available through the existing prompt.
  try{item=nativeSkill(bytes.toString('utf8'))}catch{continue}
  if(receipt.sha256!==item.sha256)throw Error('技能副本摘要与授权不符，请重新核对任务');
  if(chosen.has(item.id))continue;
  if(++count>32)throw Error('单个项目最多载入 32 个原生技能');
  chosen.set(item.id,item);
 }
 return chosen.size?[...chosen.values()]:undefined;
}
