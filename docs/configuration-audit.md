# Configuration surface audit

**Scope:** browser-visible chat, agent, builder, and image-generation preferences; the corresponding request paths; and the repository's environment-driven configuration. This is a usability/configuration audit, not a proposal to expose secrets or every internal algorithm constant in the browser.

## Findings and changes

The Settings page previously exposed only part of the generation surface. In particular, the chat endpoint and provider adapter already supported some fields (including repetition penalty, frequency/presence penalties, tool choice, and reasoning options) that the UI could not set. The Settings page now exposes and persists:

| Area | Settings |
| --- | --- |
| Sampling | temperature, top-p, top-k, top-a, min-p, frequency penalty, presence penalty, repetition penalty, seed, stop sequences, and logit bias |
| Request behavior | text/JSON-object response format, parallel tool calls, tool choice (`auto`, `required`, `none`), and provider-specific reasoning JSON |
| Agents | Architect / Builder temperature, Architect rounds and output-token cap, Builder output-token cap; existing tool-round, continuation and automatic output-budget controls |
| Images | model, size, count, steps, guidance scale (`cfg_scale`), sampler, and seed |

Chat preferences use the existing local settings store. Image preferences are stored separately. Defaults that are duplicated between browser code and server constants have regression coverage so they cannot drift silently.

## Request-path verification

- Chat: Settings input → `ui/chat.js` persistence → `generationSettings()` validation → `ui/chat-complete.js` request body → `routes/chat/sampling.ts` bounds/normalization → `routes/chat/setup.ts` dispatch options → `engine/registry.ts` optional provider parameters.
- Agent/builder: Architect controls are read by `ui/architect.js`; Builder limits are applied in `ui/chat-complete.js`. The independent host pipeline also normalizes sampling at `host/intake.ts` and carries those parameters on answer `ModelCall`s. Tests verify that contract handoff; they do not establish whether a deployment-specific adapter consumes every field upstream.
- Images: `ui/media.js` persists and validates settings → `/v1/images/generations` parses them in `routes/images.ts` → provider-specific payloads. Tests assert chat forwarding/clamping, host pass-through, and image-provider payloads.

## Provider support limits

| Image backend | Steps | Guidance (`cfg_scale`) | Sampler | Seed |
| --- | --- | --- | --- | --- |
| AI Horde | Yes | Yes | Yes | Yes (sent as a string in Horde params) |
| Pollinations | No | No | No | Yes |
| Discovered OpenAI-compatible image backends | Not forwarded | Not forwarded | Not forwarded | Not forwarded |

The image UI states these differences and notes that an explicit seed increments per image when `n` is greater than one. The OpenAI-compatible image helper sends `prompt`, `model`, `size`, and a fixed `n: 1` for each generated image; advanced quality options are not forwarded. Chat sampling options are forwarded to the selected provider, but provider support is not uniform: an upstream may ignore an option or reject the request. UI validation and server clamping prevent malformed or extreme values; they do not make an unsupported provider capability available.

## Environment and hard-coded values

The repository uses environment variables for credentials, deployment/storage selection, and operator-level controls. Examples include `ROUTER_API_KEY`, `ADMIN_SECRET`, OpenRouter keys, Turso credentials/URLs, embedding credentials/URLs, `PORT`, rate-limit settings, idle/tool limits, mesh sweep limits, and the dynamic `KONO_SPECIATION_*` family. One canonical name per setting; legacy `NOKEY_*` env aliases were removed (rename any deployment values to the `KONO_*` names). Tests also read test-only variables. These values remain server/deployment configuration—not browser preferences—because several are secrets and the rest affect shared runtime behavior or operations.

Numeric ranges and caps such as maximum output tokens, stop-sequence count/length, logit-bias entries, image steps, and seed bounds are treated as safety/compatibility guardrails, not user-adjustable server constants. They are now enforced at both the UI and request boundary where applicable and described in the OpenAPI schema.

## Deliberate UI/API boundary

The UI uses the router-managed tools toggle rather than accepting arbitrary client tool declarations. It exposes the common string modes for `tool_choice`, not named-function tool-choice objects; it offers text and JSON-object output formats, not arbitrary JSON-schema response formats. Those richer API forms remain available to direct API clients. Provider-only generation fields are surfaced only when they have a bounded, useful UI representation; this is not intended to make the dashboard a generic passthrough editor for every vendor extension.
