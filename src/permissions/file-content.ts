import {createHash} from 'node:crypto';
import {fail} from '../core/errors.js';
import {MiB} from '../../shared/project-capacity.js';

// A large entry is immutable and re-openable. No process-local handle, buffer
// or source path is included when the task manifest is published.
export type StreamFile={length:number,sha256:string,chunks:()=>Iterable<Buffer>,text:boolean,validate?:()=>void};
export type Content=Buffer|StreamFile;
export const blockBytes=2*MiB;
export const contentHash=(b:Content)=>Buffer.isBuffer(b)?createHash('sha256').update(b).digest('hex'):b.sha256;
export function equalContent(a:Content|undefined,b:Content|undefined){
 if(a===b)return true;
 if(!a||!b||a.length!==b.length)return false;
 return Buffer.isBuffer(a)&&Buffer.isBuffer(b)?a.equals(b):contentHash(a)===contentHash(b);
}
export function* blocks(b:Content){
 if(!Buffer.isBuffer(b)){yield* b.chunks();return}
 for(let i=0;i<b.length;i+=blockBytes)yield b.subarray(i,i+blockBytes);
}
export function smallContent(b:Content,limit=32*MiB){
 if(b.length>limit)fail('文件过大，请在本机查看');
 if(Buffer.isBuffer(b))return b;
 const data=Buffer.concat([...b.chunks()]);
 if(data.length!==b.length||contentHash(data)!==b.sha256)fail('输入快照已变化');
 return data;
}
export function diskSize(files:ReadonlyMap<string,Content>){
 let size=0;
 for(const b of files.values())size+=b.length;
 return size>256*MiB?size:0;
}
