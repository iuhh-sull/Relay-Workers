import {createHash} from 'node:crypto';
// Compatibility only. Fingerprints bind existing local credential slots but
// cannot supply a destination or model to a fresh installation.
const prior:Record<string,{slot:string,url:string,host:string,seats:number,external:number}>={
 "xingchi": {
  "slot": "XINGCHI_API_KEY",
  "url": "dd06a92d6d718f19b87aac7e0e648d0e3ccdef794159bcbe7427ab1028f0144b",
  "host": "00207d189221e86a34ebc9a0e15a1fb9392fba4f8a2b2a8801fdbd9154d483e8",
  "seats": 10,
  "external": 1
 },
 "keyruo": {
  "slot": "KEYRUO_API_KEY",
  "url": "c56ac5067508889e5cc7a21adf6cb11dc867f158e43c380ea67c95c293b310a9",
  "host": "cbb159576830760f5582e99c80a1fcad58b0d234ef0ba5afa4b5162414056ac7",
  "seats": 5,
  "external": 0
 }
};
export const legacySite=(id:string)=>Object.hasOwn(prior,id)?prior[id]:undefined;
const digest=(v:string)=>createHash('sha256').update(v).digest('hex');
export const legacyBinding=(url:string)=>{
 const host=digest(new URL(url).hostname.replace(/\.$/,''));
 return Object.entries(prior).find(([,p])=>p.host===host)?.[0]
};
export function validLegacy(id:string,url:string,slot:string,backend:string){
 const p=legacySite(id);
 if(p)return p.url===digest(url)&&slot===p.slot&&backend==='codex';
 return !legacyBinding(url)&&!Object.values(prior).some(p=>p.slot===slot);
}
