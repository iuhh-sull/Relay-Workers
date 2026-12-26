import {legacySite} from './legacy-sites.js';
import {z} from 'zod';

export const cliOptions=z.strictObject({
 model_auto_compact_token_limit:z.int().min(1).max(100000000).optional(),
 model_auto_compact_token_limit_scope:z.enum(['total','body_after_prefix']).optional(),
 model_post_turn_compact_threshold_percent:z.int().min(0).max(100).optional(),
 model_context_window:z.int().min(1024).max(100000000).optional(),
 model_reasoning_summary:z.enum(['auto','concise','detailed','none']).optional(),
 model_verbosity:z.enum(['low','medium','high']).optional(),
 tool_output_token_limit:z.int().min(1).max(10000000).optional(),
 hide_agent_reasoning:z.boolean().optional()
});
export const cliOptionKeys=Object.keys(cliOptions.shape);
export const runtimeKeys=['model','model_reasoning_effort',...cliOptionKeys];
export function cliSettings(values:Record<string,unknown>){
 return cliOptions.parse(Object.fromEntries(Object.entries(values).filter(([k,v])=>cliOptionKeys.includes(k)&&v!=null)));
}
const toggle=z.boolean().optional(),count=z.int().min(1).max(10000).optional();
export const retryMode=z.enum(['continuous','limited','off']);
export const retryFields={retry_mode:retryMode,retry_limit:z.int().min(1).max(100).optional()};
export const continuity=z.strictObject({
 enabled:toggle,interactions:toggle,tokens:toggle,provider:toggle,fallback:toggle,
 threshold:count,token_ratio:z.number().min(.01).max(1).optional(),
 provider_reserve:z.int().min(0).max(10000).optional(),
 retry_mode:retryMode.optional(),retries:toggle,retry_limit:z.int().min(0).max(100).optional(),
 idle:toggle,idle_minutes:count,periodic:toggle,checkpoint_every:count,
 prepare:toggle,prepare_at:count,remind:toggle,remind_at:count,verify:toggle,verify_at:count,
 native:z.enum(['default','custom']).optional(),native_tokens:cliOptions.shape.model_auto_compact_token_limit,
 native_scope:cliOptions.shape.model_auto_compact_token_limit_scope,
 native_post_turn_percent:cliOptions.shape.model_post_turn_compact_threshold_percent,
 stuck_detection:toggle,stuck_threshold:z.int().min(3).max(20).optional()
}).refine(v=>(v.native==='custom')===(v.native_tokens!==undefined),'自定义原生压缩需同时指定 Token 阈值');
type Adjustments=z.infer<typeof continuity>;
export function continuityDefaults(provider:string,registered?:boolean,upstreamGateway=false){
 return {enabled:registered??!!legacySite(provider),interactions:true,tokens:true,provider:true,
  threshold:90,token_ratio:.8,provider_reserve:5,prepare:true,remind:true,verify:true,fallback:true,
  retries:true,retry_limit:upstreamGateway?1:5,idle:true,idle_minutes:10,periodic:true,checkpoint_every:15,native:'default' as const};
}
export function effectiveContinuity(provider:string,registered?:boolean,site?:Adjustments,task?:Adjustments,upstreamGateway=false){
 const active={...continuityDefaults(provider,registered,upstreamGateway),...site,...task};
 // Explicit legacy overrides on a task still take precedence over a site's
 // newly configured mode. Keep the finite count for switching back later.
 if(task?.retry_mode===undefined&&(task?.retries!==undefined||task?.retry_limit!==undefined))delete active.retry_mode;
 if(active.native!=='custom')delete active.native_tokens;
 return active;
}

// The task form overrides the site. Unspecified native options still inherit
// the CLI profile. Explicit "default" clears a custom limit at lower levels.
export function applyNative(cli:z.infer<typeof cliOptions>,sources:Record<string,string>,
 settings:ReturnType<typeof effectiveContinuity>,site?:Adjustments,task?:Adjustments){
 const origin=(key:keyof Adjustments)=>task?.[key]!==undefined?'task':'site';
 if(settings.native==='custom'){
  cli.model_auto_compact_token_limit=settings.native_tokens;
  sources.model_auto_compact_token_limit=origin('native');
 }else if(task?.native||site?.native){
  delete settings.native_tokens;
  delete cli.model_auto_compact_token_limit;
  sources.model_auto_compact_token_limit=origin('native');
 }else if(cli.model_auto_compact_token_limit!==undefined){
  settings.native='custom';settings.native_tokens=cli.model_auto_compact_token_limit;
 }
 if(settings.native_scope!==undefined){
  cli.model_auto_compact_token_limit_scope=settings.native_scope;
  sources.model_auto_compact_token_limit_scope=origin('native_scope');
 }else if(cli.model_auto_compact_token_limit_scope)settings.native_scope=cli.model_auto_compact_token_limit_scope;
 if(settings.native_post_turn_percent!==undefined){
  cli.model_post_turn_compact_threshold_percent=settings.native_post_turn_percent;
  sources.model_post_turn_compact_threshold_percent=origin('native_post_turn_percent');
 }else if(cli.model_post_turn_compact_threshold_percent!==undefined)settings.native_post_turn_percent=cli.model_post_turn_compact_threshold_percent;
}
