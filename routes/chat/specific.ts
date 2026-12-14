/** Preferred endpoint tier. A snapshot never mixes configured keys with catalog hosts. */
import { openUpstream } from '../../engine/dispatch/upstream.ts';
import { classifyFailure } from '../../engine/dispatch/failure.ts';
import { buildOptionalParams } from '../../engine/registry.ts';
import { scoreRecord } from '../../engine/ranking.ts';
import { syntheticRecord } from '../../engine/providers/candidates.ts';
import { specificAttemptMs } from '../../engine/deadline.ts';
import type { SpecificPolicy } from '../../engine/specific-endpoints.ts';
import type { CompletionOptions, RoutingMode } from '../../types.ts';
import type { Dispatched } from '../chat-dispatch.ts';
import { shapeFromDeltas } from '../../engine/dispatch/shape.ts';
export function preferredDispatch(policy:SpecificPolicy, existing:()=>Promise<Dispatched>, mode:RoutingMode, messages:Array<{role:string;content:unknown}>, options:CompletionOptions, signal:AbortSignal, tried:Set<string>, event:(phase:string,data:Record<string,string>)=>void){
  const exhausted=new Set<string>();
  let sawRateLimit=false;
  return async():Promise<Dispatched>=>{
    if(!policy.specific_endpoint)return existing();
    for(const entry of policy.endpoints){
      if(exhausted.has(entry.id))continue;
      signal.throwIfAborted();
      const providerId=`specific-${entry.id}`, tupleId=`${providerId}::${entry.model}`;
      const control=new AbortController();
      const combined=AbortSignal.any([signal,control.signal]);
      const timer=setTimeout(()=>control.abort(new Error('Specific endpoint first-token budget exceeded.')),specificAttemptMs());
      tried.add(tupleId);event('specific_endpoint_attempt',{id:entry.id});
      try{
        const up=await openUpstream(entry.endpoint,{Authorization:`Bearer ${entry.apiKey}`},{model:entry.model,messages,...buildOptionalParams(options)},combined,true,'error');
        clearTimeout(timer);
        const cand=scoreRecord(syntheticRecord(providerId,entry.model),mode,true,1,Date.now(),false);
        event('specific_endpoint_selected',{id:entry.id});
        return {cand,up,shape:shapeFromDeltas(up.head)};
      }catch(e){
        control.abort();signal.throwIfAborted();exhausted.add(entry.id);
        if(classifyFailure(e).kind==='rate_limit')sawRateLimit=true;
        // Never surface provider error bodies or the submitted credential.
        event('specific_endpoint_exhausted',{id:entry.id});
      }finally{clearTimeout(timer);}
    }
    // Specific endpoints are a preference tier, never a terminal wall:
    // try ALL providers before returning any error. Whatever class the
    // specific failures were (rate limit, auth, 5xx, timeout), the
    // existing catalog gets its turn before anything surfaces.
    void sawRateLimit;
    event('specific_endpoint_fallback',{});
    return existing();
  };
}
