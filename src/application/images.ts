import {execFile} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {root} from '../config/paths.js';
import {wslArgs,wslPath} from '../config/windows.js';
import {safeEnv} from '../gateway.js';
import {ubuntuPackage,pypiSpec,pypiLock} from '../../shared/images.js';

const name=z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const revision=z.string().regex(/^image\.[a-zA-Z0-9_-]{1,64}$/);
const pkg=z.string().regex(ubuntuPackage);
const lock=z.string().regex(pypiLock);
const version=z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/);
const moduleName=z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const write={name,expected_revision:z.union([revision,z.literal('')]),operation_id:z.uuid(),confirmed:z.literal(true)};
export const imageRequest=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('list')}),
 z.strictObject({op:z.literal('check')}),
 z.strictObject({op:z.literal('resolve'),pypi:z.array(z.string().regex(pypiSpec)).min(1).max(16)}),
 z.strictObject({op:z.literal('build'),...write,from:name.default('default'),from_revision:revision.optional(),
  packages:z.array(pkg).max(32).default([]),wheels:z.array(moduleName).max(32).default([]),pypi:z.array(lock).max(16).default([]),
  cli:version.optional(),offline:z.boolean().default(false),refresh_packages:z.boolean().default(false)}),
 z.strictObject({op:z.literal('rollback'),...write})
]);
const digest=z.int().nonnegative();
const result=z.strictObject({
 available:z.boolean(),versions:z.array(version),recommended_cli:version,recommended_blender:version,
 items:z.array(z.strictObject({name,revision,source_revision:revision.optional(),cli:version,blender:version.optional(),package_managers:z.boolean(),gpu_mounts:z.boolean().optional(),
  packages:z.array(pkg),installed_packages:z.array(pkg).optional(),wheels:z.array(moduleName),pypi:z.array(lock),previous:revision.optional()})),
 resolved:z.array(lock).max(16).optional(),
 cached_cli:z.array(version),cached_blender:z.array(version),wheels:z.record(moduleName,version),
 cached_wheels:z.array(moduleName),cache_bytes:digest,applied_revision:revision.optional(),
 updates:z.strictObject({latest_cli:version.optional(),recommended_cli:version,
  latest_blender:version.optional(),recommended_blender:version}).optional()
});
export type ImageCatalog=z.infer<typeof result>;
const errors=new Set(['arguments','blender','build','busy','cache','checksum','cli','conflict','duplicate',
 'interrupted','missing','network','package','path','previous','probe','proxy','pypi','python','revision','source','ubuntu','wheel']);

// A distinct, fixed helper runs only in the selected local distribution.
// Arguments contain tool names and versions. They carry no project paths,
// launch options, shell syntax, credentials, mirrors or user-provided URLs.
export async function localImages(input:unknown){
 const q=imageRequest.safeParse(input);
 if(!q.success)return {error_code:'arguments'};
 if(rehearsal||process.platform!=='win32'||!process.env.SystemRoot){
  if(q.data.op==='list')return {available:false,items:[],versions:[],cached_cli:[],cached_blender:[],
    cached_wheels:[],wheels:{},cache_bytes:0};
  return {error_code:'platform'};
 }
 const env=safeEnv();
 const command=path.win32.join(process.env.SystemRoot,'System32','wsl.exe');
 const script=wslPath(path.join(root,'sandbox','images.py'),env);
 const data=Buffer.from(JSON.stringify(q.data)).toString('base64');
 if(data.length>16384)fail('工具镜像选项过多');
 try{
  const timeout=q.data.op==='list'?20000:q.data.op==='check'?40000:3500000;
  const request=promisify(execFile)(command,[...wslArgs(),'--exec','/usr/bin/python3','-I','-B',script,data],
    {env,windowsHide:true,encoding:'utf8',timeout,maxBuffer:2*1024**2});
  request.child.stdin?.end();
  const {stdout}=await request;
  const body=JSON.parse(stdout.trim());
  if(typeof body?.error_code==='string'&&errors.has(body.error_code))return {error_code:body.error_code};
  return result.parse(body);
 }catch{
  // A disconnected builder may still hold the shared lock. The workbench
  // explicitly reloads the catalog instead of retrying a mutation.
  return {error_code:'unavailable'};
 }
}
