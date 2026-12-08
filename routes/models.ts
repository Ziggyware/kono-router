import { honoApp } from "../state.ts";
import { buildModelList } from "../engine/mesh.ts";

export function registerModels() {
  honoApp.get("/v1/models", async (c) => c.json(await buildModelList()));
}
