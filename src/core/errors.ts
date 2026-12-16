import {z} from 'zod';
export class WorkerError extends Error{}
export function fail(message:string):never {throw new WorkerError(message)}
const safeKey=(value:PropertyKey)=>typeof value==='number'?String(value):
 typeof value==='string'&&/^[a-zA-Z_][a-zA-Z_0-9]{0,47}$/.test(value)&&!/(?:secret|password|^sk_|^bearer|token_[a-z0-9]{8})/i.test(value)?value:'*';
export function fieldIssues(error:z.ZodError){
 return error.issues.slice(0,8).map(i=>{
  const path=i.path.map(safeKey).join('.')||'$';
  const keys=i.code==='unrecognized_keys'?i.keys.slice(0,8).map(safeKey):undefined;
  const values=i.code==='invalid_value'?i.values.filter(v=>typeof v==='boolean'||typeof v==='number'||
    typeof v==='string'&&/^[a-z0-9_-]{1,48}$/i.test(v)&&!/^sk-/i.test(v)).slice(0,20):undefined;
  const constraint=i.code==='too_big'?'最大 '+i.maximum:i.code==='too_small'?'最小 '+i.minimum:
    i.code==='invalid_type'?'缺少或类型错误，应为 '+i.expected:
    keys?'多余字段 '+keys.join('、'):values?'可选 '+values.join('、'):
    i.code==='invalid_format'?'格式应为 '+i.format:'请核对字段格式';
  return {path,code:i.code,constraint,keys,values};
 });
}
export function reason(e:unknown){
 if(e instanceof WorkerError)return e.message;
 if(e instanceof z.ZodError)return '参数不符合任务格式 · '+fieldIssues(e).slice(0,4).map(i=>i.path+' '+i.constraint).join('，');
 const code=(e as any)?.code;
 if(typeof code==='string'&&/^(ENOSPC|EACCES|EPERM|ENOENT|EBUSY|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|SQLITE_BUSY|ERR_SQLITE_ERROR|ERR_SQLITE_CONSTRAINT)$/.test(code))return '系统错误 '+code;
 if(e instanceof SyntaxError)return '数据解析失败';
 if(e instanceof TypeError)return '数据类型异常';
 if(e instanceof RangeError)return '数据范围异常';
 return '本机操作未完成，请核对任务状态和执行回执';
}
