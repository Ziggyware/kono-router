/** Agent protocol adapters (MCP / A2A / OpenAI Responses) — see routes/protocols/*.ts. */

// Public barrel for routes/agent-protocols.ts — split along functional seams. Import surface is unchanged.
export { registerAgentProtocols } from "./protocols/responses.ts";
