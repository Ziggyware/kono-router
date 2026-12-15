// Deploy regression (2026-12-15): a `// deno.json` comment inside the
// tasks object made deno.json invalid JSON, so `deno task start` failed
// before boot and two Render deploys (297eadd, 867dba5) never went live.
Deno.test("deploy config: deno.json parses, start is deno run on $PORT app", async () => {
  const raw = await Deno.readTextFile(new URL("../deno.json", import.meta.url));
  const cfg = JSON.parse(raw); // throws on comments / trailing commas
  const start: string = cfg.tasks.start;
  if (!start.startsWith("deno run ")) throw new Error(`start must be deno run, got: ${start}`);
  if (/deno serve|--port\s+\d+/.test(start)) throw new Error(`start must not hardcode a port: ${start}`);
  if (!start.includes("main.ts")) throw new Error("start must run main.ts");
  const main = await Deno.readTextFile(new URL("../main.ts", import.meta.url));
  if (!main.includes('Deno.env.get("PORT")')) throw new Error("main.ts must honor $PORT");
  // Local ONNX prewarm is opt-in only: unconditional prewarm OOMs the
  // 512 MB host (190-260 MB RSS) alongside the remote embedding service.
  if (!/KONO_EMBED_PREWARM[^)]*\) === "1"\) \{\s*prewarmNeuralEmbed\(\)/.test(main)) {
    throw new Error("prewarmNeuralEmbed must be gated on KONO_EMBED_PREWARM=1");
  }
});
