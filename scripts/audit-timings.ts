/** Report duration-related source sites for review; never scans env values/secrets. */
import ts from "typescript";
const roots = ["engine", "routes", "toolbox", "tool-plane", "ui", "host", "learning", "compiler"];
const rows: Array<{path:string;line:number;kind:string;source:string}> = [];
async function walk(dir: string) {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) { await walk(path); continue; }
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = await Deno.readTextFile(path);
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    function visit(node: ts.Node) {
      let kind = '';
      if (ts.isCallExpression(node) && /^(?:setTimeout|setInterval|AbortSignal\.timeout|timeoutSetting|operationalNumber)$/.test(node.expression.getText(sf))) kind = 'timer';
      else if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && /^(?:[A-Z_]+_(?:MS|SEC|SECONDS)|(?:timeout|deadline|interval|wait|ttl|delay|settle|age|poll|heartbeat|cooldown|debounce)(?:_?ms|_?sec(?:onds)?)?)$/i.test(node.name.getText(sf))) kind = 'duration';
      if (kind && node.getWidth(sf) < 700) rows.push({path,line:sf.getLineAndCharacterOfPosition(node.getStart(sf)).line+1,kind,source:node.getText(sf).replace(/\s+/g,' ')});
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
}
for (const root of roots) await walk(root);
// Top-level modules also own caches, store retries, retention and cron schedules.
for (const path of ['main.ts','constants.ts','state.ts','kv-store.ts','hydrate.ts','catalog-sync.ts']) {
  const source = await Deno.readTextFile(path);
  source.split('\n').forEach((line, i) => {
    if (/(?:_MS\b|setTimeout|setInterval|Deno\.cron|operationalNumber)/.test(line)) rows.push({path,line:i+1,kind:'root-duration',source:line.trim()});
  });
}
rows.sort((a,b)=>a.path.localeCompare(b.path)||a.line-b.line);
if (Deno.args.includes('--markdown')) {
  const escape = (s: string) => s.replace(/\|/g, '\\|').replace(/`/g, "'");
  console.log(['# Runtime timing source inventory', '',
    'Generated with `deno task timing:audit --markdown`. This is a review inventory, not a claim that every match is a user setting. Timer calls, named durations and top-level schedules are included; elapsed metrics and per-call inputs may also appear. Numeric CSS transitions and code snippets are presentation/example data, not operational controls. See [settings audit](tool-settings-audit.md) for coverage and remaining fixed policies.', '',
    '| Source | Kind | Expression |', '|---|---|---|',
    ...rows.map((r) => `| ${r.path}:${r.line} | ${r.kind} | ${escape(r.source)} |`), ''].join('\n'));
} else console.log(JSON.stringify(rows,null,2));
