function assertEquals(a: unknown, b: unknown): void { if (a !== b) throw new Error(`${a} !== ${b}`); }
import { governedTopK, memoryLevel } from "../engine/memory-governor.ts";
Deno.test("memory governor levels shed hedge fan-out before OOM", () => {
  assertEquals(memoryLevel(200), "ok");
  assertEquals(memoryLevel(350), "warn");
  assertEquals(memoryLevel(420), "shed");
  assertEquals(memoryLevel(480), "critical");
  assertEquals(typeof governedTopK(3), "number");
});
