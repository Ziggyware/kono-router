import { validateSpecificInput } from '../engine/specific-endpoints.ts';
function assert(value: unknown, message = 'assertion failed'): asserts value { if (!value) throw new Error(message); }
Deno.test('provider presets are compatible exact URLs and changing provider clears credentials/model without requests', async () => {
  const html=await Deno.readTextFile('index.html');
  const select=html.match(/<select id="specific-provider"[\s\S]*?<\/select>/)?.[0];
  assert(select);
  const urls=Array.from(select.matchAll(/<option value="(https:[^"]+)"/g),m=>m[1]);
  assert(urls.length>=15 && new Set(urls).size===urls.length);
  const old=Deno.env.get('KONO_SPECIFIC_ENDPOINT_HOSTS');
  try {
    Deno.env.set('KONO_SPECIFIC_ENDPOINT_HOSTS',urls.map(url=>new URL(url).hostname).join(','));
    for(const endpoint of urls) assert(validateSpecificInput({endpoint,api_key:'test-only',model:'explicit-model'}).endpoint===endpoint);
  } finally {
    if(old===undefined)Deno.env.delete('KONO_SPECIFIC_ENDPOINT_HOSTS');else Deno.env.set('KONO_SPECIFIC_ENDPOINT_HOSTS',old);
  }
  type Element = {value:string; options?:{value:string}[]; onchange?:()=>void; oninput?:()=>void};
  const nodes:Record<string,Element>={};
  const document={getElementById:(id:string)=>nodes[id]??=( {value:''} )};
  new Function('document',await Deno.readTextFile('ui/specific-endpoints.js'))(document);
  const provider=nodes['specific-provider'],url=nodes['specific-url'];
  provider.options=[{value:''},...urls.map(value=>({value}))];
  document.getElementById('specific-key').value='do-not-forward';document.getElementById('specific-model').value='previous-model';
  provider.value=urls[0];provider.onchange!();
  assert(url.value===urls[0] && nodes['specific-key'].value==='' && nodes['specific-model'].value==='');
  url.value='https://custom.example/v1/chat/completions';url.oninput!();assert(provider.value==='');
});
