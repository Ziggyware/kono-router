/** Secret-writing admin route: stricter than legacy admin auth when unset. */
import type { Hono } from 'hono';
import { timingSafeCompare } from '../engine/core.ts';
import { fetchModelIds, specificEndpoints, validateModelsInput } from '../engine/specific-endpoints.ts';
import { openUpstream } from '../engine/dispatch/upstream.ts';
import { timeoutSetting } from '../engine/dispatch/timeouts.ts';
export function registerSpecificEndpoints(app:Hono){
  const gate:Parameters<Hono['use']>[1]=async(c,next)=>{
    c.header('Cache-Control','no-store');
    const secret=Deno.env.get('ADMIN_SECRET');
    if(!secret?.trim())return c.json({error:{message:'Configure ADMIN_SECRET to manage specific endpoints.'}},403);
    if(!timingSafeCompare(c.req.header('x-admin-secret')??'',secret))return c.json({error:{message:'Admin authentication required.'}},401);
    await next();
  };
  app.use('/v1/admin/specific-endpoints',gate);
  app.use('/v1/admin/specific-endpoints/*',gate);
  app.get('/v1/admin/specific-endpoints',c=>c.json(specificEndpoints.view()));
  // Model discovery keeps the key server-side: the browser never calls the provider.
  app.post('/v1/admin/specific-endpoints/models',async c=>{
    if(!c.req.header('content-type')?.toLowerCase().startsWith('application/json'))return c.json({error:{message:'Use application/json.'}},415);
    const body=await c.req.json().catch(()=>null);
    if(!body||typeof body!=='object'||Array.isArray(body))return c.json({error:{message:'Expected an object.'}},400);
    try{
      const target=validateModelsInput(body);
      const listed=await fetchModelIds(target,fetch,c.req.raw.signal);
      return c.json({models:listed.models,count:listed.models.length,truncated:listed.truncated,scope:'request'});
    }catch(error){
      const message=error instanceof Error?error.message:'Model list unavailable.';
      return c.json({error:{message}},message.startsWith('Model list unavailable')||message.startsWith('That endpoint')?502:400);
    }
  });
  app.on(['POST','PUT','DELETE'],'/v1/admin/specific-endpoints',async c=>{
    if(!c.req.header('content-type')?.toLowerCase().startsWith('application/json'))return c.json({error:{message:'Use application/json.'}},415);
    const body=await c.req.json().catch(()=>null);
    if(!body||typeof body!=='object'||Array.isArray(body))return c.json({error:{message:'Expected an object.'}},400);
    try{
      if(c.req.method==='PUT')return c.json(specificEndpoints.configure(body));
      if(c.req.method==='DELETE')return c.json(specificEndpoints.remove(body));
      const result=await specificEndpoints.testAndAdd(body,async entry=>{
        const control=new AbortController();
        const signal=AbortSignal.any([control.signal,c.req.raw.signal,AbortSignal.timeout(timeoutSetting('KONO_SPECIFIC_PROBE_MS',10000,60000))]);
        try{
          const up=await openUpstream(entry.endpoint,{Authorization:`Bearer ${entry.apiKey}`},{model:entry.model,messages:[{role:'user',content:'Write one short factual sentence about the purpose of software tests. Do not call tools.'}],max_tokens:128},signal,true,'error');
          // Admission proves a usable first-token commitment, not a benchmark or tool capability.
          control.abort(new Error('PROBE_COMPLETE'));
          void up.tail.return(undefined).catch(()=>{});
        }finally{control.abort();}
      });
      return c.json(result);
    }catch(error){
      const message=error instanceof Error?error.message:'Invalid configuration.';
      return c.json({error:{message}},message==='Settings changed; reload before applying.'?409:400);
    }
  });
}
