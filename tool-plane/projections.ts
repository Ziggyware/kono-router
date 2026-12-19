import { effectiveToolParameters } from "../engine/tool-settings.ts";
import { isPlainObject } from "../tools-text.ts";
import type { Json } from "../tools-text.ts";
import { listTools, normalizeToolName, resolveTool } from "./registry.ts";
import { isToolDisabled } from "./disabled.ts";

// ---------------------------------------------------------------------------
// 4. VENDOR PROJECTIONS — one registry, every wire format
// ---------------------------------------------------------------------------

export type ToolFlavor = "openai" | "openai-strict" | "anthropic" | "gemini";



/** OpenAI strict mode rejects most numeric/string constraints and demands
 *  `additionalProperties: false` with every property required. */
export function toStrictSchema(schema: unknown): Json {
  if (Array.isArray(schema)) return { type: "array", items: toStrictSchema(schema[0] ?? {}) };
  if (!isPlainObject(schema)) return {};
  const out: Json = {};
  if (Array.isArray(schema.anyOf) && schema.anyOf.length === 2 && schema.anyOf.some((b) => isPlainObject(b) && b.type === "null")) {
    // "nullable" unions: strict mode keeps anyOf but each branch must be strict.
    out.anyOf = (schema.anyOf as unknown[]).filter((b) => !(isPlainObject(b) && b.type === "null")).map(toStrictSchema);
    out.anyOf = [...(out.anyOf as unknown[]), { type: "null" }];
    if (typeof schema.description === "string") out.description = schema.description;
    return out;
  }
  if (Array.isArray(schema.type)) {
    const types = [...new Set(schema.type.map(String))];
    const typeKeys: Record<string, string[]> = {
      array: ["items", "prefixItems", "minItems", "maxItems", "uniqueItems", "contains"],
      object: ["properties", "required", "additionalProperties", "patternProperties", "minProperties", "maxProperties"],
      string: ["minLength", "maxLength", "pattern", "format"],
      number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
      integer: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
    };
    const branches = types.map((type) => {
      const branch: Record<string, unknown> = { ...schema, type };
      for (const keys of Object.values(typeKeys)) for (const key of keys) delete branch[key];
      for (const key of typeKeys[type] ?? []) if (schema[key] !== undefined) branch[key] = schema[key];
      return toStrictSchema(branch);
    });
    out.anyOf = branches;
    if (typeof schema.description === "string") out.description = schema.description;
    return out;
  }
  if (schema.type !== undefined) out.type = schema.type;
  if (typeof schema.description === "string") out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (schema.const !== undefined) out.const = schema.const;
  if (isPlainObject(schema.properties)) {
    const props: Json = {};
    const required: string[] = [];
    for (const [key, sub] of Object.entries(schema.properties)) {
      props[key] = toStrictSchema(sub);
      required.push(key);
    }
    out.properties = props;
    out.required = required;
    out.additionalProperties = false;
  }
  if (schema.items !== undefined) out.items = toStrictSchema(schema.items);
  if (Array.isArray(schema.prefixItems)) out.prefixItems = (schema.prefixItems as unknown[]).map(toStrictSchema);
  if (schema.$ref !== undefined) out.$ref = schema.$ref;
  if (isPlainObject(schema.$defs)) {
    const defs: Json = {};
    for (const [key, sub] of Object.entries(schema.$defs)) defs[key] = toStrictSchema(sub);
    out.$defs = defs;
  }
  return out;
}



const GEMINI_TYPE_MAP: Record<string, string> = {
  object: "OBJECT",
  array: "ARRAY",
  string: "STRING",
  number: "NUMBER",
  integer: "INTEGER",
  boolean: "BOOLEAN",
  null: "NULL",
};



function toGeminiSchema(schema: unknown): Json {
  if (!isPlainObject(schema)) return {};
  const out: Json = {};
  // Gemini's function schema accepts one type, not JSON-Schema type unions.
  // Prefer the collection shape for scalar-or-list parameters; the argument
  // validator can safely wrap a single text value, but a provider schema that
  // advertises only STRING may suppress valid array calls before execution.
  const union = Array.isArray(schema.type) ? schema.type.map(String).filter((t) => t !== "null") : [];
  const type = union.includes("array") ? "array" : union[0] ?? schema.type;
  if (typeof type === "string" && GEMINI_TYPE_MAP[type]) out.type = GEMINI_TYPE_MAP[type];
  if (typeof schema.description === "string") out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (isPlainObject(schema.properties)) {
    const props: Json = {};
    for (const [key, sub] of Object.entries(schema.properties)) props[key] = toGeminiSchema(sub);
    out.properties = props;
    if (Array.isArray(schema.required)) out.required = schema.required;
  }
  if (schema.items !== undefined) out.items = toGeminiSchema(schema.items);
  if (typeof schema.format === "string") out.format = schema.format;
  return out;
}



export interface ToolProjectionOptions {
  flavor?: ToolFlavor;
  names?: string[];
  includeAdmin?: boolean;
  /** Namespace the projection resolves in. Absent keeps the pre-packet
   *  global view (shared first, then alphabetical namespace) so callers
   *  that pass no namespace keep working exactly as before. When given,
   *  the projection applies the registry's local-then-shared rule: the
   *  namespace's own def wins, other namespaces' defs never appear. */
  namespace?: string;
}



/** Project the registry onto a vendor's tool-call wire format. */
export function toToolSpecs(options: ToolProjectionOptions = {}): unknown[] {
  const flavor = options.flavor ?? "openai";
  const namespace = options.namespace;
  const wanted = options.names?.length ? new Set(options.names.map((name) => resolveTool(name, namespace).tool?.name ?? normalizeToolName(name))) : null;
  const tools = listTools(namespace).filter((t) => (options.includeAdmin ? true : !t.admin) && (!wanted || wanted.has(t.name)));
  switch (flavor) {
    case "anthropic":
      return tools.map((t) => ({ name: t.name, description: t.description, input_schema: effectiveToolParameters(t) }));
    case "gemini":
      return [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(effectiveToolParameters(t)) })) }];
    case "openai-strict":
      return tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: toStrictSchema(effectiveToolParameters(t)), strict: true },
      }));
    default:
      return tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: effectiveToolParameters(t) } }));
  }
}



/** The system-prompt fragment that teaches a model the plane's conventions. */
/** How to change workspace files so the edits land exactly and the app works. */
export const WORKSPACE_DISCIPLINE = [
  "The workspace is where code work happens — a fixed convention, never a decision to debate or narrate. Do not ask whether to use it, do not describe that you will write files, do not paste whole files into the reply instead of writing them.",
  "For JS/TS work, use fs_outline to navigate declarations, fs_read_symbol to inspect exact source, and fs_find_refs for syntactic identifier matches (review for shadowing; it is not semantic resolution). Use fs_patch_symbol with the symbol id and expect_sha256 from the outline/read for body/declaration edits; dry_run previews the diff and syntax errors are refused unless explicitly forced. For non-symbol changes or other files, use fs_read/fs_grep then fs_patch with the current file text and its expected hash. `edits` is an array of objects only: each text replacement is {old,new}, each line edit is {start_line,end_line,new}; never put prose or raw diff lines in `edits`. For a multi-line change, send a unified diff string in `patch`. One call patches one file; use one call per file.",
  "A refused patch writes nothing. If argument validation says an edit is a string instead of an object, convert it only when its old/new values are clear; otherwise inspect the current file first. If the anchor is not found, stop and re-read that exact path with fs_read/fs_grep, rebuild the edit from current source, and use the fresh hash. Never retry the same stale anchor or invent surrounding text; do not rewrite the whole file.",
  "Never rewrite a multi-file app into a single file or strip its framework to work around module/JSX errors: for browser ESM with React, pin shared singletons in an importmap (`https://esm.sh/react@18.3.1`, `https://esm.sh/react-dom@18.3.1/client`, and `?external=react,react-dom` on packages that depend on them), and use JSDoc types (`/** @type {...} */`) instead of TypeScript `: Type` or `!` assertions inside raw browser `<script type=\"module\">` tags.",
  "After a set of changes run ws_check (or app_debug, which adds what the live preview observed at runtime), fix every error it reports, and repeat until it is clean; use app_debug with wait_ms to confirm the preview runs the new files.",
  "Then open the app and test it: write tests/<flow>.test.json UI cases for the behaviour the user asked for (use expect attributes/classes/checked/disabled for ARIA and control state, not only visible text) and *.test.js unit tests for non-trivial logic, run app_test {all: true}, and fix until they pass. app_debug returns recent browser console lines and whether its latest app_test result matches the current files. A build is finished only when it is clean and its tests pass; the router checks this and will send you back if not.",
].join(" ");



/** The pause this prevents: a model that narrates a plan and stops. Stating the
 *  expectation up front is cheaper than spending a continuation round later. */
export const NO_NARRATION =
  "Finish with either a real tool action or the complete result. Never announce a future action, narrate tool choice, or stop after saying you made a plan or assignment.";

/** Every tool call must serve the user's task. Tool results already in the conversation are
 *  reused; the router replays identical repeats and refuses smoke-test sweeps anyway, so
 *  saying so up front saves the wasted rounds. */
export const CALL_DISCIPLINE =
  "CALL ONLY WHAT THE TASK NEEDS. Never smoke-test, probe or 'exercise' tools to see whether they work, and never call a tool with throwaway arguments (\"test\", \"hello\", \"2 + 2\", {}); the router refuses such rounds and nothing runs. Do not repeat a call whose result is already in this conversation: same tool, same arguments, nothing changed since means the same answer (the router replays it and will end the loop if you keep going). After a failure, change the cause or the arguments before retrying. Do not re-run ws_check, app_debug or app_test until you have edited a file; when the task's checks are clean, give the final answer instead of another round.";

/** The task-board protocol avoids the impossible 'first tool call and first text' ordering. */
export const PLAN_DISCIPLINE =
  "For code/workspace requests, record the work on the task board before execution; do not print a plan preamble. Be granular: one feature task per feature (task add kind=\"feature\" creates it with scope, design, implement, test and complete sub-tasks) — never one task for a whole request. Move each sub-task to active when you start it and to done only with specific evidence (test run result, file/function names, observed values); a placeholder like \"done\" is refused, and a feature is done only when all its sub-tasks are. Do not recreate tasks the client already created for this request. Tasks the user cancelled are terminal. One-step work goes directly to workspace tools. Keep the task text scoped to the ask: a title is one line naming the outcome — reuse the user's words when they gave them, never a file list or a spec walkthrough; acceptance criteria are observable pass/fail outcomes, one per line, and never restate the injected engineering standards (units, DPI, library bans) — those are already in your instructions. Implementation detail goes in the phase notes or design, and broad work becomes sub-tasks, not fatter titles. Task text is terse: the title is at most 12 words ending at the outcome (no filler like \"properly/robust/comprehensive\", no trailing scope clauses), and notes are at most two short sentences saying how it is done — never a restated plan, never the acceptance criteria again.";

/** Source writes must land whole: no truncated files, no stub bodies,
 *  no comments standing in for code. Stated up front because the router
 *  enforces it: such writes are refused, which costs a round. */
export const SOURCE_COMPLETENESS =
  "WRITE COMPLETE CODE, NEVER STUBS. Every file you write must be complete and working as written: no partial implementations, no functions left for later, no empty or pass/.../not-implemented bodies, and never a comment standing in for code (\"// implement this\", \"TODO\", \"rest unchanged\") — comments explain code that exists, they never replace it. Do not omit code the task needs: if you cannot write the whole file now, do not write a fragment — write the full file when it is ready. The router refuses truncated or stubbed source files (unbalanced brackets, placeholder bodies), and a refused write is not work done.";

/** Engineering rules for generated projects: calculations are tested, graphics
 *  math is unit- and DPI-aware, every project ships a README. */
export const ENGINEERING_STANDARDS = [
  "PROJECT STANDARDS. (1) Always create README.md in the project root when you create a project: name and summary, features, requirements, configuration (env vars/settings with defaults), install/build instructions, run/execute instructions, test instructions, project structure, usage examples, troubleshooting and license; keep it in sync as features land.",
  "(2) Wherever code performs calculations (geometry, physics, money, units, scaling, statistics), write test cases that verify the calculation produces the expected values — known inputs, hand-computed expected outputs, an explicit tolerance for floats, and edge cases (zero, negative, extreme) — and run them before marking the test sub-task done.",
  "(3) For WebGL/canvas/3D/graphics and similar, account for screen dimensions (CSS px vs drawing-buffer px), DPI/devicePixelRatio, the world-to-clip projection (perspective/orthographic, aspect ratio, near/far), the view/camera transform, and proper scale from world units to screen pixels using screen size and DPI; resize the canvas and viewport on resize and on DPR change. Never hard-code pixel sizes.",
  "(4) Make the scale/unit of every dimensional value explicit in both comments and names: suffix variables and parameters with the unit (_mm millimeters, _um micrometers, _m meters, _km kilometers, _nm nanometers, _px pixels, _deg/_rad angles, _s/_ms time) e.g. width_mm, pixel_pitch_um, distance_km, and comment the expected unit on constants, function parameters and return values; convert units in one named helper, never inline magic factors.",
].join(" ");

/** Raw WebGL2 / GLSL ES 3.00 practice. three.js is deliberately off the table:
 *  its CDN modules fail to load in the preview sandbox (esm.sh 404s) and hide the
 *  conventions that cause most rendering bugs (handedness, depth range/direction). */
export const WEBGL_PRACTICE = [
  "WEBGL / 3D PRACTICE. Never use three.js, react-three-fiber, babylon or any CDN 3D library — write raw WebGL2: `canvas.getContext('webgl2')` (if null show a visible message, never assume it exists), GLSL ES 3.00 shaders whose FIRST bytes are `#version 300 es` (no leading newline/indent: trim template literals), `in`/`out` instead of attribute/varying, `out vec4 fragColor` instead of gl_FragColor, `texture()` instead of texture2D, `precision highp float;` in fragment shaders, float literals (1.0, never 1), VAOs, instancing (drawArraysInstanced/drawElementsInstanced) and uniform blocks for shared camera data. Keep shaders in their own files (shaders/<name>.vert, <name>.frag) or one named constant each, so errors can be reported as file(line).",
  "HANDEDNESS: state the convention once in README and in the math module. WebGL's clip/NDC space is left-handed (+x right, +y up, +z into the screen). The usual gl-matrix style world/view space is right-handed (camera looks down -z) and the perspective matrix performs the flip; mixing a left-handed asset or lookAt with a right-handed projection gives mirrored scenes and inside-out faces. Matrices are column-major, uploaded with uniformMatrix4fv(loc, false, m) and applied as clip = P * V * M * vec4(pos, 1.0). A model matrix with a negative determinant (a mirror) reverses triangle winding: pick frontFace(CCW) with CCW-wound meshes and enable CULL_FACE only once the scene is verified. Normals use transpose(inverse(mat3(M))).",
  "DEPTH: gl.enable(DEPTH_TEST), request `depth: true`, clear COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT every frame. NDC z in [-1, 1] is mapped by gl.depthRange(0, 1) to window depth [0, 1] (gl_FragCoord.z); depth is non-linear (~1/z), so choose near as large as the scene allows (never 0, >= 0.1 in meters-scale scenes) and far no larger than needed, or z-fighting appears. Default is depthFunc(LESS or LEQUAL) with clearDepth(1.0). Reversed-Z (near -> 1, far -> 0, depthFunc(GREATER), clearDepth(0.0), swapped near/far in the projection) only pays off with a float depth buffer (DEPTH_COMPONENT32F renderbuffer/texture) AND a [0, 1] clip range (EXT_clip_control: `const cc = gl.getExtension('EXT_clip_control'); cc?.clipControlEXT(cc.LOWER_LEFT_EXT, cc.ZERO_TO_ONE_EXT)`, check it is non-null first); in WebGL's default [-1, 1] range it gains nothing, so use it only when both are available and otherwise keep the standard convention. Linearize sampled depth with z_ndc = 2.0*d - 1.0; linear = 2.0*n*f / (f + n - z_ndc*(f - n)). Draw opaque geometry first (depth write on), then transparent geometry sorted back-to-front with depthMask(false). Astronomical/huge scales: subtract the camera position in float64 on the CPU and upload camera-relative positions.",
  "SIZE AND DEBUGGING: set canvas.width/height = round(clientSize * devicePixelRatio), call gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight) and derive the aspect from the drawing buffer on resize and DPR change. After gl.compileShader check COMPILE_STATUS and after linkProgram check LINK_STATUS; on failure throw an Error containing the shader's file name and gl.getShaderInfoLog / getProgramInfoLog, and log non-empty info logs even when compilation succeeded (they hold warnings). The preview console prints these as `path/name.ext(123): error: message` with three source lines around it — read them, fix the named line, and never silence them. Check gl.getError() after setup code while developing.",
  "WEBGL PERFORMANCE (use these by default): (1) PARALLEL SHADER COMPILE: create, compile and link EVERY shader/program first, and only then read COMPILE_STATUS / LINK_STATUS / info logs — reading after each compile serializes the driver; with `const ext = gl.getExtension('KHR_parallel_shader_compile')` poll `gl.getProgramParameter(prog, ext.COMPLETION_STATUS_KHR)` once per animation frame until every program is true (show a loading message), then check status and print the logs (warnings too). Build all programs once at startup, never during animation. (2) Draw calls: instancing (vertexAttribDivisor + drawElementsInstanced) for repeated meshes, one VAO per mesh, a std140 UBO for per-frame camera/light data (uniformBlockBinding + bindBufferBase), interleaved vertex buffers, Uint16/Uint32 indices, and sort by program/texture to minimise state changes. Cache uniform locations once after link; never call getUniformLocation, createBuffer, or allocate typed arrays/objects inside the frame loop (preallocate and reuse; update with bufferSubData). (3) Memory/textures: immutable storage (texStorage2D/texStorage3D, bufferData once with STATIC_DRAW), mipmaps plus LINEAR_MIPMAP_LINEAR and EXT_texture_filter_anisotropic when present, compressed textures (WEBGL_compressed_texture_s3tc/astc/etc1 when present) for large assets, RGBA16F/RGBA32F render targets only after checking EXT_color_buffer_float, invalidateFramebuffer after using temporary attachments. (4) Frame pacing: one requestAnimationFrame loop using the timestamp it passes, clamp dt, render only when something changed for static scenes, cap devicePixelRatio (about 2) to bound fill rate, request powerPreference 'high-performance', antialias only for the main pass (use MSAA renderbuffers via renderbufferStorageMultisample for offscreen passes), keep preserveDrawingBuffer false, and GPU-side work (transform feedback or a texture-based update) for large particle counts instead of per-frame CPU uploads. (5) Robustness: handle webglcontextlost (preventDefault, stop) and webglcontextrestored (rebuild everything), and never assume an extension exists — feature-detect every one and keep a working fallback. The studio template 'Raw WebGL2 (no libraries)' implements these patterns end to end.",
].join(" ");

export const TEAM_DISCIPLINE =
  "When at least two steps are independent, call agent_team after recording their task-board items: assign one self-contained task per agent, up to four, and include the task id, narrowest role, goal, exact files owned, and acceptance check. Roles are capability-scoped: builder/debugger write code, tester writes tests, reviewer/researcher are read-only. Do the delegated work in this request, inspect reports and reviewer verdict, fix failures, and settle task statuses. Never substitute prose about delegation for the actual call.";



export function toolPreamble(names?: string[]): string {
  const tools = (names?.length ? [...new Set(names.map((n) => resolveTool(n).tool?.name ?? normalizeToolName(n)))] : listTools().filter((t) => !t.admin).map((t) => t.name))
    .filter((n) => !isToolDisabled(n));
  return [
    "You have server-side tools executed by the kono-router tool plane.",
    `Available: ${tools.join(", ")}.`,
    "Call them with a single valid JSON object of arguments; the router executes them and returns the result as a tool message.",
    "Prefer tools to guessing: web_search/web_fetch for current facts, fs_* for durable files, memory_* across conversations, rag_* for large documents, calculate/data/time/crypto for exact computation.",
    "Batch independent read-only calls (web_search, web_fetch, fs_read, fs_list, fs_grep, rag_search, memory_recall, calculate) in ONE round — the router runs them in parallel. Never serialize independent searches or reads one per round; only sequence calls that depend on an earlier result or mutate state.",
    ...(tools.some((name) => name.startsWith("code_")) ? [
      "For saved workspace JS/TS bindings, use fs_semantic for type-aware definitions and references; check the workspace signature and limitations. For repository code questions, start with code_overview; use code_query for semantic search, code_feature for feature-to-code/test mapping, code_file for file structure, code_symbol for definitions and callers/callees, code_dependencies for import impact, code_tests for related test cases, code_routes for endpoint-to-handler mapping, code_split_plan for safe module boundaries, code_audit for indexed structural findings, and code_cycles for runtime/UI load-order hazards. Check index freshness and fingerprint before relying on cached results; feature-linked tests are hints, not proof of direct coverage.",
    ] : []),
    NO_NARRATION,
    CALL_DISCIPLINE,
    ...(tools.includes("fs_patch") ? [PLAN_DISCIPLINE, ENGINEERING_STANDARDS, WEBGL_PRACTICE, WORKSPACE_DISCIPLINE] : []),
    ...(tools.includes("fs_write") || tools.includes("fs_patch") ? [SOURCE_COMPLETENESS] : []),
    ...(tools.includes("agent_team") ? [TEAM_DISCIPLINE] : []),
  ].join(" ");
}
