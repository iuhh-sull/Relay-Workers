import type {RecordJob} from '../state.js';
import type {effectiveContinuity} from '../config/runtime.js';

// Older tasks have only three numeric options. They keep their existing
// behaviour and never pick up a later edit to the site policy.
export const settings=(r:RecordJob):Partial<ReturnType<typeof effectiveContinuity>>=>
 r.context?.configSnapshot?.continuity??r.job?.continuity??{};
export const automaticHandoff=(r:RecordJob)=>settings(r).fallback!==false;
export function idleDelay(r:RecordJob){
 // Idle resource release is a lifecycle policy. Keep it independent from the
 // optional continuity features controlled by `enabled`.
 const policy=settings(r),idle_minutes=policy.idle_minutes??10;
 return policy.idle===false||!Number.isSafeInteger(idle_minutes)||idle_minutes<1?Infinity:idle_minutes*60000;
}
export function markers(r:RecordJob){
 const c=settings(r),n=r.context?.threshold??c.threshold??90;
 if(c.enabled===false||c.interactions===false)return {};
 return {prepare:c.prepare===false?undefined:c.prepare_at??n-15,
  remind:c.remind===false?undefined:c.remind_at??n-10,
  verify:c.verify===false?undefined:c.verify_at??n-5};
}
