// The client request is authoritative. A box method, a code-mode entry point
// and a hosted search declaration belong to different tool domains.
type Target={type:'function_call'|'custom_tool_call',name:string,namespace?:string};
function* entries(tools?:any[]):Generator<Target>{
 if(!Array.isArray(tools))return;
 for(const group of tools){
  const nested=group?.type==='namespace';
  const members=nested?group.tools:[group];
  if(!Array.isArray(members))continue;
  for(const tool of members){
   if(typeof tool?.name!=='string'||!['function','custom'].includes(tool.type))continue;
   const namespace=nested?group.name:tool.namespace;
   yield {type:tool.type==='function'?'function_call':'custom_tool_call',name:tool.name,
    ...(namespace!=null?{namespace}:{})};
  }
 }
}
export function declared(item:any,tools?:any[]){
 for(const t of entries(tools))if(t.type===item.type&&t.name===item.name&&t.namespace===(item.namespace??undefined))return true;
 return false;
}

// Some Responses relays drop "functions" or join it to the tool name.
// Only these two typed wrappers can use this shorthand. Never strip a
// different namespace or conflate a function call with a custom call.
export function codeName(item:any){
 const name=item?.type==='custom_tool_call'?'exec':item?.type==='function_call'?'wait':undefined;
 if(!name)return;
 if(item.namespace==='functions'&&item.name===name||
    item.namespace==null&&(item.name===name||item.name==='functions.'+name))return name;
}
export function codeTarget(tools:any[],name:'exec'|'wait',source?:any){
 let found:Target|undefined,collision=false;
 for(const t of entries(tools)){
  if(codeName(t)!==name){
   if(t.name===name&&t.type===source?.type)collision=true;
   continue;
  }
  if(source&&source.name===t.name&&(source.namespace??undefined)===t.namespace)return t;
  if(!found||t.namespace==='functions')found=t;
 }
 if(collision&&source?.namespace==null&&source?.name===name)return;
 return found;
}
export const codeMode=(tools:any[])=>!!codeTarget(tools,'exec');
export function codeEntries(tools:any[]){
 const exec=codeTarget(tools,'exec');
 if(!exec)return [];
 const wait=codeTarget(tools,'wait');
 return (wait?[exec,wait]:[exec]).map(t=>({name:t.namespace?t.namespace+'.'+t.name:t.name,call_type:t.type}));
}
