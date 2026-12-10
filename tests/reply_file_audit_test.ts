import { executeTool } from '../tools.ts';
const source = await Deno.readTextFile('ui/workspace-kit-harvest.js');
const harvest = new Function(`${source.slice(0,source.indexOf('function kitLastAssistantText'))};return wspHarvestBlocks;`)();
const pkg = '{"name": "todo-ai-app", "version": "1.0.0", "main": "server.js", "scripts": {"start": "node server.js"}, "dependencies": {"express": "^4.18.2"}}';
function assert(ok:unknown,message='assertion failed'): asserts ok {if(!ok)throw new Error(message);}
const fence=(info='json',code=pkg)=>'```'+info+'\n'+code+'\n```';
const cases: Array<[string,string,string|null,string?]> = [
 ['01 plain filename label','package.json\n\n'+fence(),'package.json'],
 ['02 backtick label without colon','`package.json`\n\n'+fence(),'package.json'],
 ['03 bold filename label','**package.json**\n\n'+fence(),'package.json'],
 ['04 heading filename label','### package.json\n\n'+fence(),'package.json'],
 ['05 metadata preserves case',fence('json file=Package.JSON'),'Package.JSON'],
 ['06 metadata preserves nested paths',fence('json title="config/package.json"'),'config/package.json'],
 ['07 reject metadata traversal',fence('json file=../package.json'),null],
 ['08 reject comment traversal',fence('js','// file: ../app.js\nconst a=1;'),null],
 ['09 reject drive paths',fence('json file=C:/package.json'),null],
 ['10 canonicalize harmless dot segments',fence('json file=./config/./package.json'),'config/package.json'],
 ['11 extensionless filenames dedupe safely in dotted folders',fence('text file=dir.v1/Dockerfile')+'\n'+fence('text file=dir.v1/Dockerfile'),'dir.v1/Dockerfile'],
 ['12 tilde fences','package.json\n\n~~~json\n'+pkg+'\n~~~','package.json'],
 ['13 longer fences','package.json\n\n````json\n'+pkg+'\n````','package.json'],
 ['14 shorter nested fences remain content','````md\n```json\n{}\n```\n````','NOTES.md','```json\n{}\n```\n'],
 ['15 indented closing fences do not leak into CRLF content','package.json\r\n\r\n```json\r\n'+pkg+'\r\n   ```\r\n','package.json',pkg+'\r\n'],
 ['16 incomplete closing fence never saved','````json\n'+pkg+'\n```',null],
 ['17 inline backticks cannot close fence',fence('js','const code = "```";'),'app.js','const code = "```";\n'],
];
for(const [name,text,path,content] of cases) Deno.test('reply files '+name,()=>{
 const blocks=harvest(text);
 if(path===null){assert(blocks.length===0,JSON.stringify(blocks));return;}
 assert(blocks[0]?.path===path,JSON.stringify(blocks));
 assert(blocks[0].content===(content??pkg+'\n'),JSON.stringify(blocks));
 if(name.startsWith('11'))assert(blocks[1].path==='dir.v1/Dockerfile-2',JSON.stringify(blocks));
});
Deno.test('reply files 18 nested HTML uses relative asset paths',()=>{
 const blocks=harvest(fence('html file=pages/index.html','<html><head></head><body></body></html>')+'\n'+fence('css file=assets/app.css','body {color:red}'));
 assert(blocks[0].content.includes('href="../assets/app.css"'),JSON.stringify(blocks));
});
Deno.test('reply files 19 every independent script is linked',()=>{
 const blocks=harvest(fence('html','<html><body></body></html>')+'\n'+fence('js file=a.js','const a=1;')+'\n'+fence('js file=b.js','const b=2;'));
 assert(blocks[0].content.includes('src="a.js"')&&blocks[0].content.includes('src="b.js"'),JSON.stringify(blocks));
});
Deno.test('reported package content survives durable storage and line/byte reads unchanged',async()=>{
 const caps={namespace:'package-audit-'+crypto.randomUUID()};
 assert((await executeTool('fs_write',{path:'package.json',content:pkg},{caps})).ok);
 for(const args of [{path:'package.json'},{path:'package.json',byte_offset:0,encoding:'utf8'}]){
  const result=await executeTool('fs_read',args,{caps});
  assert(result.ok&& (result.result as any).content===pkg,JSON.stringify(result));
 }
});
Deno.test('reported package content remains visible in JSON highlighting',async()=>{
 const markdown=await Deno.readTextFile('ui/core-markdown.js');
 const highlight=new Function(markdown.slice(0,markdown.indexOf('const mdlib'))+';return highlightCode;')();
 const html=highlight(pkg,'json');
 const text=html.replace(/<[^>]+>/g,'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
 assert(text===pkg,'highlighted single-line JSON must not become {} or disappear');
});
