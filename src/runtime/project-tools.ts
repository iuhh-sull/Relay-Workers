import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {packageHosts,type Compute} from '../../shared/compute.js';
import {imageAdmin} from '../application/image-admin.js';
import {contentHash,type Content} from '../permissions/file-content.js';
import {wslArgs} from '../config/windows.js';

type Inventory={available:string[],image:string,image_revision:string,packages_enabled:boolean,workspace_cli:boolean,packages?:string[],venv_ready?:boolean};
export function toolsPresent(packages:string[],info:Inventory){
 const has=(name:string)=>info.available.includes(name);
 return (!packages.includes('nodejs')||has('node')&&has('npm'))&&
  (!packages.includes('python3-pip')||has('python3')&&(has('pip')||has('pip3'))&&info.venv_ready!==false&&!!info.packages?.includes('python3-venv'));
}
export function toolPlan(profile:Compute|undefined,info:Inventory,files:ReadonlyMap<string,Content>){
 if(!profile?.prepare_tools||profile.revision||!profile.packages||!profile.workspace_cli||
    !info.packages_enabled||!info.workspace_cli||info.image!==profile.image||!info.image_revision)return;
 const hosts=profile.package_hosts??packageHosts;
 const inputs=[...files.keys()].filter(f=>/(^|\/)(package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|pyproject\.toml|requirements[^/]*\.txt|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock)$/.test(f)).sort();
 const python=inputs.some(f=>!/(?:json|yaml|yarn\.lock)$/.test(f))&&hosts.includes('pypi.org')&&hosts.includes('files.pythonhosted.org');
 const node=inputs.some(f=>/(?:json|yaml|yarn\.lock)$/.test(f))&&hosts.includes('registry.npmjs.org');
 const packages=[...python&&!toolsPresent(['python3-pip'],info)?['ca-certificates','python3-pip','python3-venv']:[],
  ...node&&!toolsPresent(['nodejs'],info)?['nodejs','npm']:[]];
 if(!packages.length)return;
 // Identical tools share the read-only image. A lockfile change only changes
 // the project dependency key. No project data goes into the builder.
 const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const key=hash([1,process.arch,wslArgs(),info.image,info.image_revision,packages,[...hosts].sort()]);
 return {name:'tools-'+key.slice(0,24),from:info.image,from_revision:info.image_revision,packages,
  dependencies:hash([key,inputs.map(f=>[f,contentHash(files.get(f)!)])])};
}
export async function prepareTools(plan:NonNullable<ReturnType<typeof toolPlan>>,check:()=>void,admin=imageAdmin,
 report?:(message:string)=>void){
 const {dependencies,...request}=plan;
 check();
 const catalog=await admin({op:'list'});
 check();
 if(!('items' in catalog)||!catalog.available){report?.('镜像目录不可用');return}
 report?.('本地工具下载缓存 '+Math.ceil(catalog.cache_bytes/1048576)+' MiB');
 const base=catalog.items.find(i=>i.name===request.from);
 if(!base||base.revision!==request.from_revision){report?.('基础镜像修订已变化');return}
 const existing=catalog.items.find(i=>i.name===request.name);
 if(existing){
  if(existing.source_revision===base.revision&&existing.cli===base.cli&&request.packages.every(p=>existing.installed_packages?
      existing.installed_packages.includes(p):existing.package_managers||existing.packages.includes(p)))
   return {image:existing.name,revision:existing.revision};
  report?.('已有工具镜像的来源、版本或安装清单不匹配');
  return;
 }
 check();
 let receipt=await admin({op:'ensure',...request,expected_revision:''});
 while('status' in receipt&&receipt.status==='running'){
  await delay(1500);
  check();
  receipt=await admin({op:'status',operation_id:receipt.operation_id});
 }
 check();
 if('status' in receipt&&receipt.status==='completed'&&receipt.image?.name===request.name&&
    receipt.image.source_revision===base.revision&&receipt.image.cli===base.cli)return receipt.compute;
 report?.('工具镜像准备未完成 · '+('error_code' in receipt&&receipt.error_code||'image'));
}
