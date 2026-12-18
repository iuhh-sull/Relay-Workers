// Channel events describe observable work. No provider payload or terminal
// text is needed to label a task, and none belongs in this projection.
export type ResponsePhase='network'|'thinking'|'responding'|'stream'|'remote_tool'|'retry'
export type Phase=ResponsePhase|'starting'|'queued'|'approval'|'tools'|'receipts'|
 'handoff'|'collecting'|'preparing'|'waiting'|'input'|'offline'
export type Charge={currency:string,amount:number,receipts:number}
export type ExecutionPhase={
 kind?:Phase,signal_at?:number,unresponsive?:boolean,
 context_tokens?:number,context_limit?:number,total_tokens?:number,
 charges?:Charge[]
}
