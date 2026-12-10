function assert(ok:unknown,message='assertion failed'): asserts ok {if(!ok)throw new Error(message);}
const source=await Deno.readTextFile('ui/editor-agentic.js');
const plan=new Function(source+';return EditorRefactorPlan;')();
Deno.test('parallel refactor plans use scoped read-only reviewers and a single verified writer',()=>{
 for(const count of [2,3]){
  const result=plan.create('src/app.ts',count);
  assert(result.lanes.length===count);
  const json=result.prompt.split('\n').slice(1,-1).join('\n');
  const team=JSON.parse(json);
  assert(team.agents.length===count && team.agents.every((a:any)=>a.role==='reviewer'&&a.task.includes('src/app.ts')));
  assert(result.prompt.includes('expect_sha256')&&result.prompt.includes('checkpoint')&&result.prompt.includes('ws_check'));
  assert(result.prompt.includes('If a lane fails')&&result.prompt.includes('unavailable'));
 }
 for(const path of ['', 'src/', 'x\ny']){
  let failed=false;try{plan.create(path);}catch{failed=true;}assert(failed);
 }
});
Deno.test('review UI never sends or overwrites buffers, and rejects context changes before staging',()=>{
 const wsp:any={editing:'app.js',dirty:false,stale:false};
 let staged='',notices=0,scope='one',out='';const button:any={};
 const open=new Function('wsp','chatCtl','wsReadScope','preferences','kitOut','koHead','esc','$','stagePrompt','toast',source+';return editorAgenticReview;')(
  wsp,null,()=>scope,{refactorReviewers:'2'},(s:string)=>out=s,()=>'',(s:string)=>s,()=>button,(s:string)=>staged=s,()=>notices++);
 wsp.dirty=true;open();assert(notices===1&&!out&&!staged);
 wsp.dirty=false;open();assert(out.includes('Nothing runs until you send'));
 scope='two';button.onclick();assert(!staged);
 open();button.onclick();assert(staged.includes('agent_team'));
});
Deno.test('modern editor palettes have readable token contrast and preserve overlay geometry',async()=>{
 const css=await Deno.readTextFile('ui/editor-semantic.css');
 const prefs=await Deno.readTextFile('ui/preferences.js');
 const luminance=(hex:string)=>{
  const c=hex.match(/\w\w/g)!.map(x=>parseInt(x,16)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
  return c[0]*.2126+c[1]*.7152+c[2]*.0722;
 };
 for(const name of ['aurora','tokyo','graphite','paper']){
  assert(prefs.includes(name+':'),name+' must be selectable');
  const block=css.match(new RegExp(':root\\[data-editor-theme="'+name+'"\\] #wsp-ed \\{([^}]+)'))![1];
  const colors=[...block.matchAll(/--editor-([\w]+):#([\da-f]{6})/g)];
  const bg=luminance(colors.find(c=>c[1]==='bg')![2]);
  for(const color of colors.filter(c=>c[1]!=='bg')){
   const fg=luminance(color[2]),ratio=(Math.max(bg,fg)+.05)/(Math.min(bg,fg)+.05);
   assert(ratio>=4.5,`${name} ${color[1]} contrast ${ratio}`);
  }
  assert(!/font|padding|line-height/.test(block),'palette must not change geometry');
 }
 assert((await Deno.readTextFile('ui/workspace-editor.js')).includes("'data-editor-theme'"));
});
