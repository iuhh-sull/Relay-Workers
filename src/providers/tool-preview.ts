import {redact} from '../privacy.js';
import type {ToolPreview} from '../../shared/tool-activity.js';

// The adapter already knows what is inside functions.exec. Associate a
// display-only summary with the checked item without changing its wire form.
const previews=new WeakMap<object,ToolPreview>();
export const toolPreview=(item:object)=>previews.get(item);
type Step={name:string,args?:Record<string,unknown>};
function target({name,args}:Step){
 if(!args)return;
 let value:unknown;
 if(name==='exec_command'||name==='run'){
  value=args.cmd??args.command??(Array.isArray(args.argv)?args.argv.join(' '):undefined);
 }else if(name==='apply_patch'&&typeof args.patch==='string'){
  value=/^\*\*\* (?:Add|Update|Delete) File: ([^\r\n]+)/m.exec(args.patch)?.[1];
 }else if(name==='write_stdin'){
  if(Number.isSafeInteger(args.session_id))value='#'+args.session_id;
 }else if(name==='list_files')value=args.path||'.';
 else if(['edit_file','read_file','write_file','view_image'].includes(name))value=args.path;
 // Never include input text, file contents, patch bodies or search terms.
 if(typeof value!=='string')return;
 const line=redact(value.slice(0,2048)).split(/[\r\n]/,1)[0].replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ').trim();
 return line.slice(0,160)+(line.length>160||value.length>2048||/[\r\n]/.test(value)?'…':'');
}
export function describeCall<T extends object>(item:T,calls:Step[],denied?:string):T{
 const counts=new Map<string,number>();
 const steps:ToolPreview['steps']=[];
 for(const [index,call] of calls.entries()){
  const {name}=call;
  counts.set(name,(counts.get(name)??0)+1);
  if(index<23||index===calls.length-1)steps.push({name,target:target({name:name.replace(/^mcp__box__/,''),args:call.args})});
 }
 previews.set(item,{counts:[...counts].map(([name,count])=>({name,count})),steps,denied});
 return item;
}
