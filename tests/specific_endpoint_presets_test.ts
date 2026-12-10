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
  type Element = {value:string; options?:{value:string}[]; hidden?:boolean; onchange?:()=>void; oninput?:()=>void; append?:(...n:Element[])=>void; replaceChildren?:(...n:Element[])=>void};
  const nodes:Record<string,Element>={};
  const document={getElementById:(id:string)=>nodes[id]??=( {value:'',append(){},replaceChildren(){}} )};
  new Function('document',await Deno.readTextFile('ui/specific-endpoints.js'))(document);
  const provider=nodes['specific-provider'],url=nodes['specific-url'];
  provider.options=[{value:''},...urls.map(value=>({value}))];
  document.getElementById('specific-key').value='do-not-forward';document.getElementById('specific-model').value='previous-model';
  provider.value=urls[0];provider.onchange!();
  assert(url.value===urls[0] && nodes['specific-key'].value==='' && nodes['specific-model'].value==='');
  url.value='https://custom.example/v1/chat/completions';url.oninput!();assert(provider.value==='');
});

Deno.test('specific endpoint model picker loads ids from the router and still allows manual entry', async () => {
  const html = await Deno.readTextFile('index.html');
  assert(html.includes('id="specific-models-load"') && html.includes('id="specific-model-pick"') && html.includes('id="specific-model-pick-row"'), 'model picker controls must exist');
  assert(html.includes('id="specific-model" required maxlength="200"'), 'manual model entry stays required');
  type El = {
    value: string; hidden?: boolean; textContent?: string; inert?: boolean; children: El[];
    options?: { value: string }[]; append(...nodes: El[]): void; replaceChildren(...nodes: El[]): void;
    onclick?: () => void; onchange?: () => void; oninput?: () => void; reportValidity?: () => boolean;
  };
  const make = (): El => ({ value: '', children: [], append(...n) { this.children.push(...n); }, replaceChildren(...n) { this.children = n; } });
  const nodes: Record<string, El> = {};
  const el = (id: string) => nodes[id] ??= Object.assign(make(), { reportValidity: () => true });
  const document = { getElementById: el, createElement: () => make() };
  const calls: Array<{ path: string; method: string; body: Record<string, string> }> = [];
  let listed: unknown[] = ['model-b', 'model-a'];
  const req = async (path: string, options: { method: string; body?: Record<string, string> }) => {
    calls.push({ path, method: options.method, body: options.body ?? {} });
    if (options.method === 'GET') return { revision: 'rev-1', specific_endpoint: false, use_existing_system_when_specific_exhausted: false, endpoints: [] };
    return { models: listed, count: (listed as string[]).length, truncated: false };
  };
  new Function('document', 'creds', 'req', await Deno.readTextFile('ui/specific-endpoints.js'))(document, () => ({ url: 'https://router.example' }), req);
  const status = el('specific-status'), pick = el('specific-model-pick'), pickRow = el('specific-model-pick-row'), model = el('specific-model'), key = el('specific-key'), url = el('specific-url');
  el('specific-provider').options = [{ value: '' }];
  url.value = 'https://api.example.com/v1/chat/completions';
  key.value = 'browser-held-key';
  // Model loading requires a loaded routing revision, so load first like the operator does.
  el('specific-load').onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  el('specific-models-load').onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const call = calls.find((entry) => entry.path === '/v1/admin/specific-endpoints/models');
  assert(call && call.method === 'POST', 'models must be listed through the admin route');
  assert(call!.body.endpoint === url.value && call!.body.api_key === 'browser-held-key');
  assert(call!.body.model === undefined, 'listing models must not require a model id');
  assert(pick.children.map((child) => child.value).join() === 'model-b,model-a');
  assert(pickRow.hidden === false && (status.textContent ?? '').includes('2 models'));
  // Selecting a reported id fills the editable field; the key stays until the operator submits.
  pick.value = 'model-a'; pick.onchange!();
  assert(model.value === 'model-a' && key.value === 'browser-held-key');
  // An endpoint that reports nothing leaves manual entry in charge.
  listed = [];
  el('specific-models-load').onclick!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert(Boolean(pickRow.hidden) && (status.textContent ?? '').includes('manually'));
  // Changing the URL must never leave another endpoint's ids on screen.
  pickRow.hidden = false;
  url.oninput!();
  assert(Boolean(pickRow.hidden) && pick.children.length === 0);
});
