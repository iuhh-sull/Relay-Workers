import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import {z} from 'zod';
import {safeEnv} from './gateway.js';
import {state,root,fail} from './policy.js';
import {inspectBox} from './box.js';
import {rehearsal} from './core/variant.js';
import {wslArgs,wslPath} from './config/windows.js';
const name=z.string().regex(/^[a-z][a-z0-9-]{0,35}$/);
const names=z.array(z.string().regex(/^[a-z0-9][a-zA-Z0-9.+_-]{0,62}$/)).min(1).max(16);
export const componentArgs={action:z.enum(['list','register','install','check','rollback']),name:name.optional(),packages:names.optional(),commands:names.optional()};
const file=path.join(state,'components.json');
const registered=z.record(name,z.object({packages:names,commands:names}));
let busy=false;
export async function component(v:any){
 const defs=registered.parse(fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{jq:{packages:['jq'],commands:['jq']}});
 if(v.action==='check')return {registered:defs,environment:await inspectBox()};
 if(v.action==='list')return {registered:defs,busy};
 if(rehearsal)fail('本地演练不修改组件或隔离镜像');
 if(busy)fail('有镜像构建正在执行');
 const id=v.name;
 if(v.action==='register'){
  if(!id||!v.commands||!v.packages)fail('需提供组件名、Ubuntu 包和命令名');
  defs[id]={packages:v.packages,commands:v.commands};
  fs.mkdirSync(state,{recursive:true});fs.writeFileSync(file,JSON.stringify(defs,null,2));return {registered:id,installed:false}
 }
 if(v.action==='install'&&(!id||!Object.hasOwn(defs,id)))fail('需先登记组件');
 const script=wslPath(path.join(root,'sandbox','components.py'),safeEnv());
 const args=[...wslArgs(),'--exec','/usr/bin/python3',script,v.action];
 if(v.action==='install')args.push(id,defs[id].packages.join(','),defs[id].commands.join(','));
 busy=true;fs.mkdirSync(state,{recursive:true});
 const p=path.join(state,'build.json');
 fs.writeFileSync(p,JSON.stringify({state:'building',name:id}));
 void promisify(execFile)(path.join(process.env.SystemRoot!,'System32','wsl.exe'),args,{env:safeEnv(),windowsHide:true,timeout:1800000})
 .then(({stdout})=>{fs.writeFileSync(p,JSON.stringify({...JSON.parse(stdout.trim()),state:'ready'}))})
 .catch(()=>{fs.writeFileSync(p,JSON.stringify({state:'failed',message:'请检查签名源、包和命令名，旧镜像保持可用。'}))}).finally(()=>{busy=false});
 return {state:'building',action:v.action,check:'worker_components action=check'}
}
export function buildInfo(){
 const p=path.join(state,'build.json');return fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):null
}
