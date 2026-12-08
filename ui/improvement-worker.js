importScripts('/ui/editor-typescript-5.9.3.js');
const core = fetch('/ui/editor-lib.es5-5.9.3.d.ts').then((r) => { if (!r.ok) throw new Error('Core types unavailable'); return r.text(); });
// Retain a handler on the early fetch rejection until a request arrives.
core.catch(() => {});
self.onmessage = async ({ data }) => {
  try {
    if (typeof data?.path !== 'string' || typeof data.before !== 'string' || typeof data.after !== 'string' || data.before.length > 16000 || data.after.length > 16000) throw new Error('Invalid validation input');
    const library = await core;
    const issues = (source) => {
      const options = { allowJs: true, checkJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
      const file = ts.createSourceFile(data.path, source, options.target, true);
      const lib = ts.createSourceFile('lib.es5.d.ts', library, options.target, true);
      const host = { getSourceFile: (name) => name === data.path ? file : name === 'lib.es5.d.ts' ? lib : undefined, getDefaultLibFileName: () => '', writeFile() {}, getCurrentDirectory: () => '/', getDirectories: () => [], fileExists: (name) => name === data.path, readFile: () => undefined, getCanonicalFileName: (n) => n, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n' };
      const program = ts.createProgram([data.path, 'lib.es5.d.ts'], options, host);
      const syntax = program.getSyntacticDiagnostics(file);
      if (syntax.length) throw new Error('Syntax errors: ' + ts.flattenDiagnosticMessageText(syntax[0].messageText, ' '));
      return program.getSemanticDiagnostics(file).map((d) => d.code + ':' + ts.flattenDiagnosticMessageText(d.messageText, ' '));
    };
    const before = issues(data.before), after = issues(data.after);
    for (const issue of after) {
      const at = before.indexOf(issue);
      if (at < 0) throw new Error('New type diagnostic: ' + issue);
      before.splice(at, 1);
    }
    self.postMessage({ ok: true });
  } catch (e) { self.postMessage({ ok: false, error: String(e.message).slice(0, 500) }); }
};
