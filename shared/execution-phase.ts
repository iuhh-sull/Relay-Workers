// Channel events describe observable work. No provider payload or terminal
// text is needed to label a task, and none belongs in this projection.
export type ResponsePhase='network'|'thinking'|'responding'|'stream'|'remote_tool'|'retry'
export type Phase=ResponsePhase|'starting'|'queued'|'approval'|'tools'|'receipts'|
 'handoff'|'waking'|'collecting'|'preparing'|'waiting'|'input'|'offline'
export type Charge={currency:string,amount:number,receipts:number}
export type ExecutionPhase={
 kind?:Phase,next_retry_at?:number,signal_at?:number,unresponsive?:boolean,
 retry_scope?:'request'|'site'|'model',
 retry_cause?:'backoff'|'retry_after'|'cooldown'|'probe'|'window',
 context_tokens?:number,context_limit?:number,total_tokens?:number,
 non_cached_tokens?:number,cache_hit_ratio?:number,
 charges?:Charge[]
}
