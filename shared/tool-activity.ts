// Local presentation only. These descriptors are neither executable inputs
// nor authorization or verification evidence.
export type ToolPreview={
 counts:{name:string,count:number}[]
 steps:{name:string,target?:string}[]
 denied?:string
}
export type ToolOutcome={
 resolved?:ToolPreview
 received?:boolean
 skipped?:boolean
 started?:number
 finished?:number
 failed?:number
 code?:number
 uncertain?:boolean
 timeout?:boolean
 interrupted?:boolean
 duration_ms?:number
}
