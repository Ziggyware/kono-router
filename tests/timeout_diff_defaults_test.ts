import "../tools.ts";
import { runtimeSettingsSnapshot } from "../engine/runtime-settings.ts";
function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
Deno.test("former 15 second timeout defaults are 30 seconds in server and browser settings", async () => {
  const settings = runtimeSettingsSnapshot().settings;
  for (const key of ["KONO_CHAT_KILL_CEIL_FAST_MS", "KONO_CHAT_KILL_CEIL_SMART_MS", "KONO_CHAT_KILL_CEIL_CODE_MS", "KONO_IMAGE_JOB_STATUS_MS", "KONO_TOOL_WORKFLOW_STATUS_TIMEOUT_MS", "KONO_TOOL_FS_READ_SYMBOL_TIMEOUT_MS", "KONO_TOOL_WS_CHECK_TIMEOUT_MS"]) {
    const setting = settings.find(s=>s.name===key);
    assert(setting?.default === 30000, `${key}: ${setting?.default}`);
  }
  // skill_* tools declare 120s in toolbox/skills.ts (memory-kind aggregation):
  for (const n of ["CATALOG", "HISTORY", "ROLLBACK", "RESUME"]) {
    const key = `KONO_TOOL_SKILL_${n}_TIMEOUT_MS`;
    assert(settings.find(s=>s.name===key)?.default === 120000, `${key} default must match its declared 120s`);
  }
  // The 120s read-idle kill is gone: upstream silence is a stall
  // checkpoint, not an abort. Stall and wall-budget defaults:
  assert(settings.find(s=>s.name==="KONO_UPSTREAM_READ_IDLE_MS") === undefined, "the read-idle kill setting must be removed");
  assert(settings.find(s=>s.name==="KONO_UPSTREAM_STALL_CHECKPOINT_MS")?.default === 60000, "stall checkpoint default must be 60s");
  assert(settings.find(s=>s.name==="KONO_RUN_WALL_BUDGET_MS")?.default === 1800000, "shared wall budget default must be 1800s");
  assert(settings.find(s=>s.name==="KONO_CHAT_TIMEOUT_FAST_MS") === undefined, "per-mode deadlines are replaced by the shared budget");
  const source = await Deno.readTextFile("ui/timing-settings.js");
  const timings = new Function(`${source};return globalThis.KONO_UI_TIMINGS;`)();
  for (const key of ["timing_editor_completion_1", "timing_improvement_io_1", "timing_workspace_analyze_1"]) assert(timings[key].default===30000,key);
});
Deno.test("diff highlighting preserves genuine blank lines and copied text without block/newline double spacing", async () => {
  const source = await Deno.readTextFile("ui/core-markdown.js");
  const highlight = new Function(`${source.slice(0,source.indexOf("const mdlib"))};return highlightCode;`)();
  const patch = '--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n-old\n+new\n \n+\n-\n <tag>\n';
  for (const lang of ["diff", "patch", "udiff"]) {
    const html = highlight(patch,lang);
    const text = html.replace(/<[^>]*>/g,"").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&");
    assert(text===patch,"highlighting must preserve every newline and escaped text");
  }
  const css = await Deno.readTextFile("ui/dashboard.css");
  assert(/\.hl-diff-line\s*\{\s*display:\s*inline;/.test(css),"newline-delimited diff spans must not be block elements");
});
