import {action,post,validId,type Data} from './protocol.js'
import {fileProgress} from './file-progress.js'

type Upload={file:string,relative_path?:string,blob:File}
const hash=async(bytes:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
 b=>b.toString(16).padStart(2,'0')).join('')
export async function submissionBody(input:Data){
 const uploads=input.files as Upload[]|undefined
 if(!uploads?.some(f=>f.blob))return {body:input}
 const files=await fileProgress('正在校验附件…',async report=>{
   const files=[]
   report(0,uploads.length)
   for(const {file,relative_path,blob} of uploads){
     files.push({file,relative_path,bytes:blob.size,sha256:await hash(await blob.arrayBuffer())})
     report(files.length,uploads.length)
   }
   return files
 })
 const body={...input,files}
 return {body,encode:(operation_id:string)=>{
   const head=new TextEncoder().encode(JSON.stringify({...body,operation_id}))
   const size=new ArrayBuffer(4)
   new DataView(size).setUint32(0,head.length)
   return new Blob([size,head,...uploads.map(row=>row.blob)],{type:'application/octet-stream'})
 }}
}

// One form may be submitted again after a network failure. Only the hash and
// operation number survive between attempts, never an extra copy of the files.
export function taskForm(){
  let last: {digest:string,operation:string}|undefined
  return async (input:Data)=>{
    const {body,encode}=await submissionBody(input)
    const bytes=new TextEncoder().encode(JSON.stringify(body))
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).join('.')
    const operation_id=last?.digest===digest?last.operation:crypto.randomUUID()
    last={digest,operation:operation_id}
    const verify=(data:Data)=>{
      if(data.operation_id!==operation_id||typeof data.id!=='string'||!validId(data.id))
        throw Error('未收到本次创建回执')
      return data.id
    }
    try{
      const send=()=>post('new',{...body,operation_id},encode?.(operation_id))
      return verify(await (Array.isArray(input.files)&&input.files.length?
        fileProgress('正在上传到本机并创建任务…',send):send()))
    }catch(error){
      // A missing response must not create a second task or start an assistant.
      const result=await fileProgress('正在核对创建回执…',()=>action('local_submission_receipt',{operation_id})).catch(()=>undefined)
      if(result&&result.state!=='unknown')return verify(result)
      throw error
    }
  }
}
