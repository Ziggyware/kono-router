// Secret controls intentionally do not use browser storage or export helpers.
(() => {
  const $ = id => document.getElementById(id);
  const status=$('specific-status'),controls=$('specific-controls');
  let snapshot=null,busy=false;
  const target=()=>creds().url;
  let loadedTarget='';
  const render=data=>{
    snapshot=data;loadedTarget=target();controls.hidden=false;
    $('specific-enabled').checked=data.specific_endpoint;
    $('specific-fallback').checked=data.use_existing_system_when_specific_exhausted;
    const list=$('specific-list');list.replaceChildren();
    for(const entry of data.endpoints){
      const row=document.createElement('div');row.className='setrow';
      const label=document.createElement('span');label.textContent=`${entry.host} · ${entry.model} · probe ${entry.verified_at}`;
      const remove=document.createElement('button');remove.type='button';remove.className='btn q';remove.textContent='Remove';
      remove.onclick=()=>run('DELETE',{id:entry.id});row.append(label,remove);list.append(row);
    }
    if(!data.endpoints.length)list.textContent='No validated endpoints. Failed probes are never admitted.';
  };
  async function run(method,values={}){
    if(busy)return;
    if(method!=='GET'&&(!snapshot||loadedTarget!==target())){status.textContent='Connection changed; load routing again.';return;}
    busy=true;status.textContent=method==='POST'?'Probing endpoint (no admission until successful)…':'Updating routing…';
    const origin=target();
    controls.inert=true;
    try{
      const data=await req('/v1/admin/specific-endpoints',{method,admin:true,strict:true,...(method==='GET'?{}:{body:{revision:snapshot.revision,...values}})});
      if(origin!==target()){snapshot=null;controls.hidden=true;status.textContent='Connection changed during request. Reload routing.';return;}
      render(data);status.textContent=method==='POST'?'Probe succeeded; endpoint added. Apply the routing flags to enable it.':'Loaded/applied in this running process only.';
    }catch{status.textContent='Operation failed. Nothing untested was admitted. Check admin authentication, allowlisted host, endpoint/model/key, quota and connectivity; reload after concurrent edits.';}
    finally{busy=false;controls.inert=false;$('specific-key').value='';}
  }
  const provider=$('specific-provider'),url=$('specific-url');
  provider.onchange=()=>{
    // Changing provider never carries a previous provider's credential/model along.
    $('specific-key').value='';$('specific-model').value='';
    url.value=provider.value;
  };
  url.oninput=()=>{
    provider.value=Array.from(provider.options).some(option=>option.value===url.value)?url.value:'';
  };
  $('specific-load').onclick=()=>run('GET');
  $('specific-save').onclick=()=>run('PUT',{specific_endpoint:$('specific-enabled').checked,use_existing_system_when_specific_exhausted:$('specific-fallback').checked});
  $('specific-add').onsubmit=event=>{
    event.preventDefault();
    if(!$('specific-add').reportValidity())return;
    const values={endpoint:$('specific-url').value,model:$('specific-model').value,api_key:$('specific-key').value};
    $('specific-key').value='';
    void run('POST',values);
  };
})();
