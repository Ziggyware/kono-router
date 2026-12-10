/** Process-local, probe-gated preferred endpoints. Never serialize secret captures. */
import { privateAddress } from '../toolbox/web/ssrf.ts';
export interface SpecificEndpoint { id:string; endpoint:string; apiKey:string; model:string; verifiedAt:string }
export interface SpecificPolicy { specific_endpoint:boolean; use_existing_system_when_specific_exhausted:boolean; endpoints:readonly SpecificEndpoint[] }
export function validateSpecificInput(value: unknown) {
  const body=value as Record<string,unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected an endpoint configuration object.');
  const endpoint=typeof body.endpoint==='string'?body.endpoint.trim():'';
  const apiKey=typeof body.api_key==='string'?body.api_key.trim():'';
  const model=typeof body.model==='string'?body.model.trim():'';
  let url:URL;try{url=new URL(endpoint);}catch{throw new Error('Invalid endpoint URL.');}
  const hosts=(Deno.env.get('KONO_SPECIFIC_ENDPOINT_HOSTS')??'').split(',').map(s=>s.trim().toLowerCase()).filter(Boolean);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||privateAddress(url.hostname)||!hosts.includes(url.hostname.toLowerCase())||(url.port&&url.port!=='443')) throw new Error('Endpoint must be HTTPS on a deployment-allowlisted public host, without credentials, query, fragment or custom port.');
  if(!url.pathname.endsWith('/chat/completions')) throw new Error('Supply the exact OpenAI-compatible /chat/completions URL.');
  if(!apiKey||apiKey.length>4096||/[\r\n\x00]/.test(apiKey))throw new Error('A valid API key is required.');
  if(!model||model.length>200||/[\x00-\x1f]/.test(model))throw new Error('An explicit provider model ID is required.');
  return {endpoint:url.href,apiKey,model};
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
