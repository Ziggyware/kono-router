/** Process-local, probe-gated preferred endpoints. Never serialize secret captures. */
import { privateAddress } from '../toolbox/web/ssrf.ts';
import { timeoutSetting } from './dispatch/timeouts.ts';
export interface SpecificEndpoint { id:string; endpoint:string; apiKey:string; model:string; verifiedAt:string }
export interface SpecificPolicy { specific_endpoint:boolean; use_existing_system_when_specific_exhausted:boolean; endpoints:readonly SpecificEndpoint[] }
/** Exact HTTPS /chat/completions URL on a deployment-allowlisted public host. */
function endpointUrl(raw: unknown) {
  const value=typeof raw==='string'?raw.trim():'';
  let url:URL;try{url=new URL(value);}catch{throw new Error('Invalid endpoint URL.');}
  const hosts=(Deno.env.get('KONO_SPECIFIC_ENDPOINT_HOSTS')??'').split(',').map(s=>s.trim().toLowerCase()).filter(Boolean);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||privateAddress(url.hostname)||!hosts.includes(url.hostname.toLowerCase())||(url.port&&url.port!=='443')) throw new Error('Endpoint must be HTTPS on a deployment-allowlisted public host, without credentials, query, fragment or custom port.');
  if(!url.pathname.endsWith('/chat/completions')) throw new Error('Supply the exact OpenAI-compatible /chat/completions URL.');
  return url;
}
function apiKeyOf(raw: unknown) {
  const apiKey=typeof raw==='string'?raw.trim():'';
  if(!apiKey||apiKey.length>4096||/[\r\n\x00]/.test(apiKey))throw new Error('A valid API key is required.');
  return apiKey;
}
export function validateSpecificInput(value: unknown) {
  const body=value as Record<string,unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected an endpoint configuration object.');
  const url=endpointUrl(body.endpoint);
  const apiKey=apiKeyOf(body.api_key);
  const model=typeof body.model==='string'?body.model.trim():'';
  if(!model||model.length>200||/[\x00-\x1f]/.test(model)) throw new Error('An explicit provider model ID is required.');
  return {endpoint:url.href,apiKey,model};
}
export const MODEL_LIST_LIMIT = 500;
/** The `GET <base>/models` URL beside an accepted chat completions URL. */
export function modelsUrlFor(endpoint: string) {
  const url=endpointUrl(endpoint);
  url.pathname=url.pathname.replace(/\/chat\/completions$/,'/models');
  return url;
}
/** Endpoint/key pair for a model-list request: no model id is needed yet. */
export function validateModelsInput(value: unknown) {
  const body=value as Record<string,unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected an endpoint configuration object.');
  return {url:modelsUrlFor(typeof body.endpoint==='string'?body.endpoint:''),apiKey:apiKeyOf(body.api_key)};
}
/** Model ids from OpenAI-compatible `{data:[{id}]}`, `{models:[…]}` or `{data:[string]}`. */
export function modelIds(payload: unknown, limit=MODEL_LIST_LIMIT) {
  const data=(payload as {data?:unknown})?.data, models=(payload as {models?:unknown})?.models;
  const rows=Array.isArray(data)?data:Array.isArray(models)?models:[];
  const ids=new Set<string>();
  for(const row of rows){
    const id=typeof row==='string'?row:typeof (row as {id?:unknown})?.id==='string'?(row as {id:string}).id
      :typeof (row as {name?:unknown})?.name==='string'?(row as {name:string}).name:'';
    const clean=id.trim().slice(0,200);
    if(!clean||/[\x00-\x1f\x7f]/.test(clean))continue;
    ids.add(clean);
    if(ids.size>=limit)break;
  }
  return [...ids].sort((a,b)=>a.localeCompare(b));
}
/** Bounded, credential-free model discovery. Never echoes the key or the provider body. */
export async function fetchModelIds(target:{url:URL;apiKey:string}, fetchImpl:typeof fetch=fetch, signal?:AbortSignal) {
  const control=new AbortController();
  const combined=signal?AbortSignal.any([signal,control.signal]):control.signal;
  const timer=setTimeout(()=>control.abort(new Error('TIMEOUT_MODELS')),timeoutSetting('KONO_SPECIFIC_MODELS_MS',10000,60000));
  try{
    const response=await fetchImpl(target.url.href,{method:'GET',headers:{authorization:`Bearer ${target.apiKey}`,accept:'application/json'},redirect:'error',signal:combined});
    if(!response.ok){void response.body?.cancel().catch(()=>{});throw new Error('MODELS_UNAVAILABLE');}
    const ids=modelIds(JSON.parse(await readCapped(response,256*1024)||'null'));
    if(!ids.length)throw new Error('MODELS_EMPTY');
    return {models:ids,truncated:ids.length>=MODEL_LIST_LIMIT};
  }catch(error){
    // Provider bodies, keys and parser messages never reach the caller.
    throw new Error(/MODELS_EMPTY/.test(String(error))?'That endpoint returned no model ids.':'Model list unavailable. Check endpoint, key, quota and network access.');
  }finally{clearTimeout(timer);control.abort();}
}
async function readCapped(response:Response,cap:number){
  if(!response.body)return '';
  const reader=response.body.getReader();const chunks:Uint8Array[]=[];let total=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      if(!value?.length)continue;
      total+=value.length;
      if(total>cap){void reader.cancel().catch(()=>{});throw new Error('MODELS_TOO_LARGE');}
      chunks.push(value);
    }
  }finally{void reader.cancel().catch(()=>{});}
  const joined=new Uint8Array(total);let at=0;
  for(const chunk of chunks){joined.set(chunk,at);at+=chunk.length;}
  return new TextDecoder().decode(joined);
}
export class SpecificEndpointRegistry {
  private entries:SpecificEndpoint[]=[];
  private enabled=false;
  private fallback=false;
  private revision=crypto.randomUUID();
  private check(revision:unknown){if(revision!==this.revision)throw new Error('Settings changed; reload before applying.');}
  view(){return {revision:this.revision,scope:'process',persistent:false,specific_endpoint:this.enabled,use_existing_system_when_specific_exhausted:this.fallback,endpoints:this.entries.map(e=>({id:e.id,host:new URL(e.endpoint).host,model:e.model,verified_at:e.verifiedAt,api_key_configured:true}))};}
  capture():SpecificPolicy{return {specific_endpoint:this.enabled,use_existing_system_when_specific_exhausted:this.fallback,endpoints:this.entries.map(e=>({...e}))};}
  configure(body:Record<string,unknown>){
    this.check(body.revision);
    if(typeof body.specific_endpoint!=='boolean'||typeof body.use_existing_system_when_specific_exhausted!=='boolean')throw new Error('Both routing flags must be booleans.');
    if(body.specific_endpoint&&!this.entries.length)throw new Error('Test and add an endpoint before enabling specific routing.');
    this.enabled=body.specific_endpoint;this.fallback=body.use_existing_system_when_specific_exhausted;this.revision=crypto.randomUUID();return this.view();
  }
  async testAndAdd(body:Record<string,unknown>,probe:(entry:ReturnType<typeof validateSpecificInput>)=>Promise<void>){
    this.check(body.revision);
    const revision=this.revision, input=validateSpecificInput(body);
    if(this.entries.length>=16)throw new Error('Endpoint limit reached (16).');
    if(this.entries.some(e=>e.endpoint===input.endpoint&&e.apiKey===input.apiKey&&e.model===input.model))throw new Error('Endpoint/key/model already added.');
    try{await probe(input);}catch{throw new Error('Endpoint probe failed. Nothing was added; check endpoint, model, key, quota and network access.');}
    this.check(revision); // A concurrent configuration change invalidates this admission.
    this.entries.push({...input,id:crypto.randomUUID(),verifiedAt:new Date().toISOString()});this.revision=crypto.randomUUID();return this.view();
  }
  remove(body:Record<string,unknown>){this.check(body.revision);if(!this.entries.some(e=>e.id===body.id))throw new Error('Unknown endpoint.');this.entries=this.entries.filter(e=>e.id!==body.id);this.revision=crypto.randomUUID();return this.view();}
}
export const specificEndpoints=new SpecificEndpointRegistry();
