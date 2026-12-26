# Provider keys and licensing

SourceFoundry can operate public feeds without a commercial search provider. When search discovery is useful, the current high-level source-feed API supports Tavily, Exa, and Serper.

## Bring your own key

In a self-hosted installation, set the chosen key only in the worker environment, and in the API environment too when you use [instant search](instant-search.md):

| Provider | Environment variable | Approved endpoint |
|---|---|---|
| Tavily | `TAVILY_API_KEY` | `https://api.tavily.com/search` |
| Exa | `EXA_API_KEY` | `https://api.exa.ai/search` |
| Serper | `SERPER_API_KEY` | `https://google.serper.dev/news` or `/search` |
| Brave (instant search) | `BRAVE_SEARCH_API_KEY` | `https://api.search.brave.com/res/v1/web/search` |
| YouTube | `YOUTUBE_API_KEY` | `https://www.googleapis.com/youtube/v3/search` |

Then set `provider` to `tavily`, `exa`, or `serper` on the discovery source. SourceFoundry chooses the official endpoint, applies a result cap, strips provider-specific response fields, and emits the same source-item contract.

Never place a provider key in a source request, source URL, feed purpose, query, prompt, or metadata. The API actively rejects credential-shaped metadata on autonomous workspaces. The single exception is a tenant provider connection, below.

## Each tenant's own keys

When several products share one installation, each can bring its own provider accounts instead of spending the operator's.

1. The operator sets `SOURCEFOUNDRY_CREDENTIALS_KEY` (32 random bytes, `openssl rand -hex 32`) on the API and the worker. `/v1/meta` then lists `provider-connections:tenant`.
2. The tenant stores a key once: `PUT /v1/provider-connections/tavily` with `{"apiKey": "..."}`. It is encrypted with AES-256-GCM, bound to that tenant and provider, and never returned: `GET /v1/provider-connections` shows only the provider and last four characters. `DELETE` revokes it.
3. A discovery source with `"providerKeys": "tenant"` runs only on that tenant's key. If the tenant has none, the source fails visibly and makes no provider call; it never falls back to the installation's key. Other sources use the tenant's key when present, otherwise the worker environment.

Connectable providers: `tavily`, `exa`, `serper`, `brave`, `youtube`, `github`, `x`, `apify`, `firecrawl`. Source feeds accept `youtube` (YouTube Data API search) alongside Tavily, Exa and Serper; autonomous workspaces may use it only with `providerKeys: "tenant"`.

Losing the master key makes stored connections unreadable: affected sources fail visibly and tenants store their keys again.

## What open source changes

Open source lets operators run SourceFoundry themselves and connect accounts they already control. It removes the need for SourceFoundry to pay for every self-hosted search call.

It does not cancel an upstream provider's terms, grant content rights, or permit reselling provider access. Each operator remains responsible for its provider agreement, quotas, collected content, retention, and downstream use.

## Hosted SourceFoundry

A hosted service has two safe models:

1. SourceFoundry uses its own keys only for provider lanes covered by an agreement that permits the hosted customer use.
2. The customer creates an encrypted provider connection (see "Each tenant's own keys" above). The hosted control plane resolves that credential at execution time and never stores it in the feed definition or exposes it to the agent.

At small scale the first model may appear simpler, but provider rights and variable cost become a real release gate before paid or broad customer use. The portable self-hosted core is not dependent on that commercial decision.
