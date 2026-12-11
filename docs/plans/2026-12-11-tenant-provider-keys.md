# Tenant provider keys

## Problem
Discovery reads provider keys only from the worker's environment. One key set serves every tenant of an installation, so a product cannot bring its own Tavily, YouTube or other account, and every tenant's discovery spends the operator's quota. `docs/provider-keys.md` already names the intended model ("hosted model 2"): the customer creates an encrypted provider connection, which the control plane resolves at execution time and never exposes to the agent. It is not built.

## Outcome
- **A tenant stores its own key for a provider.**
  - `PUT /v1/provider-connections/{provider}` with `{ "apiKey": "…" }`, authenticated as that tenant.
  - The key is encrypted at rest (AES-256-GCM). A master key in `SOURCEFOUNDRY_CREDENTIALS_KEY` encrypts it, and the ciphertext is bound to its tenant and provider, so it cannot be moved to another tenant.
  - Responses show only the provider, the last four characters and timestamps. `GET` lists connections; `DELETE` revokes one.
  - This endpoint is the one place a provider key may appear in a request. The rule that keys never appear in source descriptions, URLs, queries or metadata is unchanged.
- **The worker resolves keys per run, from the source's tenant.**
  - A tenant's own key always wins over the installation's.
  - A discovery source created with `"providerKeys": "tenant"` runs only on its tenant's key. If there is none, the source fails visibly ("tenant has no Tavily key"); it never falls back to the installation's key.
  - Sources without the flag behave exactly as today, so existing tenants are unaffected.
- **YouTube in source feeds.** The source-feed contract accepts `provider: "youtube"` for discovery, using the existing YouTube Data API adapter. With `providerKeys: "tenant"` it runs on the product's own YouTube key.
- **Discovery by consumers.** `GET /v1/meta` advertises `provider-connections:tenant` only when the master key is configured.

## Already exists
| What | Where | Reuse |
|---|---|---|
| Intended design | `docs/provider-keys.md` hosted model 2 | Implemented as written. |
| Provider → key-name map | `discoveryToken` in `src/ingest/discovery.ts` | Becomes a table used both by env lookup and by connections. |
| Tenant authentication | `authenticate`, `assertAccessTenantId` in `src/server.ts` | Same access rules as source feeds. |
| Credential-shaped metadata rejection | `src/agent-access.ts` | Unchanged; the flag is named `providerKeys`, not a credential. |
| YouTube search adapter | `src/ingest/discovery.ts` (`provider === 'youtube'`) | Reached from source feeds. |
| Repositories | `postgres-repository.ts`, `testing/memory-repository.ts` | Three new methods each. |

## Trust and cost boundary
- Keys are written once, never returned, never logged. They are decrypted only in the worker, for one fetch, and passed to the provider's official endpoint as that provider requires.
- A lost master key makes stored connections unreadable. The affected sources then fail visibly, and tenants re-enter their keys.
- Cost moves to the tenant's own provider account for flagged sources.

## Migration
`004_provider_connections.sql`, mirrored in `supabase/migrations`. Additive; no existing table changes.

## Undo
Revert. The table can stay; nothing else reads it.
