import ignore from 'ignore';
import {createHash} from 'node:crypto';
import {canonicalManifest,type ManifestRow} from '../../shared/copy-manifest.js';
import {contentHash} from './file-content.js';
import {fail} from '../core/errors.js';
import type {Files} from './bundle.js';

export function allowFiles(patterns=''){
 if(!patterns.trim())return (_name:string)=>true;
 if(patterns.includes('\0')||patterns.length>131072)fail('请核对白名单规则');
 const lines=patterns.split(/\r?\n/).filter(v=>v.trim()&&!v.startsWith('#'));
 if(!lines.length||lines.some(v=>v.startsWith('!')||v.length>512))fail('白名单每行填写一个包含模式，排除项放在忽略规则中');
 const rules=ignore().add(lines);
 return (name:string)=>rules.ignores(name);
}
export function manifestOf(files:Files):ManifestRow[]{
 return [...files].map(([file,data])=>({file,bytes:data.length,sha256:contentHash(data)}));
}
export function previewHash(rows:ManifestRow[]){
 return createHash('sha256').update(canonicalManifest(rows)).digest('hex');
}
export function verifyPins(pins:ManifestRow[]|undefined,files:Files,subset=false){
 if(!pins)return;
 const map=new Map(pins.map(item=>[item.file,item]));
 if(!subset&&files.size!==map.size)fail('已锁定的文件清单发生变化，请重新预览');
 for(const [name,data] of files){
  const expected=map.get(name);
  if(!expected||expected.bytes!==data.length||expected.sha256!==contentHash(data))fail('文件与锁定的 SHA-256 清单不符，请重新预览并确认');
 }
}
