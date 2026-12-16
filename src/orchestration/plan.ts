import {z} from 'zod';
import {checkText,fail} from '../policy.js';
import {UUID} from '../sessions/events.js';

export const planFields={
 priority:z.int().min(0).max(9).optional(),
 depends_on:z.array(z.string().regex(UUID)).max(100).optional(),
 requirement:z.enum(['verified','accepted']).optional(),
 group:z.string().min(1).max(64).optional(),
 deadline:z.int().positive().optional()
};
export const planInput=z.strictObject(planFields).transform(v=>{
 const depends_on=v.depends_on??[];
 if(new Set(depends_on).size!==depends_on.length)fail('请移除重复的依赖任务');
 if(v.requirement&&!depends_on.length)fail('请先选择前置任务');
 return {priority:v.priority??0,depends_on,group:checkText(v.group??'default'),...(v.deadline!==undefined?{deadline:v.deadline}:{}),
  ...(v.requirement?{requirement:v.requirement}:{})};
});
export type Plan=z.infer<typeof planInput>;
