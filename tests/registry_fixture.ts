import { endpointCoverage } from "../engine/providers.ts";

// Routing tests inspect internal coverage, not a removed management API.
export async function registryResponse(): Promise<Response> {
  const coverage = await endpointCoverage();
  return Response.json({ ...coverage, data: coverage.endpoints });
}
