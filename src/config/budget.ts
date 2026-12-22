import {legacySite} from './legacy-sites.js';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {continuity} from './runtime.js';
import {modelSchema} from './fields.js';
import {hasCredential} from '../privacy.js';

const integer=z.int().nonnegative();
const rule=z.strictObject({limit:z.int().positive(),windowMs:z.int().positive().max(86400000)});
export const siteSchema=z.strictObject({
 strict_effort:z.boolean().optional(),effort_policy:z.enum(['warn','strict']).optional(),request_mib:z.int().min(1).max(32).optional(),
 concurrency:integer.optional(),continuity:continuity.optional(),
 paused:z.boolean().optional(),
 models:z.array(modelSchema.refine(id=>!/^sk-/i.test(id)&&!hasCredential(id))).min(1).max(100)
  .refine(items=>new Set(items).size===items.length).optional(),
 reserved:z.strictObject({main:integer,other:integer}).refine(r=>Number.isSafeInteger(r.main+r.other)).optional(),
 requests:rule.optional(),tokens:rule.optional()
});
export type SitePolicy=z.infer<typeof siteSchema>;
export const budgetSchema=z.strictObject({
 sites:z.record(z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/),siteSchema).optional(),
 legacySharedPool:z.boolean().optional(),slots:integer.optional(),perGroup:integer.optional(),
 byProvider:z.record(z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/),integer).optional(),
 externalSlots:z.strictObject({xingchi:integer.optional(),keyruo:integer.optional()}).optional(),
 bytes:integer.optional(),tokens:integer.optional(),
 maxCpuPercent:z.number().positive().optional(),cpuPerSlot:z.number().positive().optional(),
 maxRssBytes:integer.positive().optional(),memoryPerSlot:integer.positive().optional(),
 diskReserveBytes:integer.optional(),diskPerSlot:integer.positive().optional()
}).refine(b=>b.cpuPerSlot===undefined||b.maxCpuPercent!==undefined)
 .refine(b=>b.memoryPerSlot===undefined||b.maxRssBytes!==undefined);
export type Budget=z.infer<typeof budgetSchema>;
function localBudget(state:string){
 const file=path.join(state,'scheduler.json');
 const st=fs.lstatSync(file,{throwIfNoEntry:false});
 if(!st)return {};
 if(!st.isFile()||st.nlink!==1||st.size>16384||path.relative(file,fs.realpathSync.native(file))!=='')
  throw Error('调度配置文件异常');
 return JSON.parse(fs.readFileSync(file,'utf8'));
}

export function readBudgetAt(state:string,configured?:Budget){
 try{return budgetSchema.parse(configured===undefined?localBudget(state):configured)}
 catch{return null}
}

export function sharedPool(provider:string,budget:Budget){
 const site=budget.sites?.[provider];
 return budget.legacySharedPool===true&&!legacySite(provider)&&(!site||Object.keys(site).every(key=>key==='continuity'));
}
