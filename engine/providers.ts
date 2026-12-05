/** Provider catalog, sync, candidate ranking and image catalog — see engine/providers/*.ts. */

// Public barrel for engine/providers.ts — split along functional seams. Import surface is unchanged.
export { analyzeModelCapabilities } from "./capabilities.ts";
export type { ModelCapabilityProfile } from "./capabilities.ts";
export { serviceJsonProviderList, buildOptionalParams, OPENROUTER_OCT2026_FREE_FALLBACK, parseServiceJsonRegistry, isFileReadable, loadTextFile, discoverServiceJsonPath, buildProviderIdFromEndpointName, authHeadersForEndpoint, validateServiceJsonProvider, makeServiceJsonProvider } from "./registry.ts";
export { interleaveByProvider, breakerProviderId, IQ_POPULATION_MEAN, IQ_CREDIBILITY_FLOOR, scoreRecord, totalCatalogPulls } from "./ranking.ts";
export { PROVIDERS, activeProviderList, resolveProviderById } from "./providers/catalog.ts";
export { CATALOG_KV_PREFIX, DISCOVERY_META_PREFIX, isUntouchedSeed, runCatalogSyncBody, runSyncProviderTask, seedVirtualRecords } from "./providers/sync.ts";
export type { CatalogRow, SyncProviderTask } from "./providers/sync.ts";
export { allSweepCandidates, endpointCoverage, getRankedCandidates, runCanaryProbeOnTopCandidates, runResurrectionProbe, syntheticRecord } from "./providers/candidates.ts";
export { IMAGE_KV_PREFIX, IMAGE_MODEL_RE, hydrateImageCatalog, isImageModelId } from "./providers/images.ts";
