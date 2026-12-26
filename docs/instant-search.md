# Instant search

`POST /v1/search` runs one query while the caller waits. Use a source feed for anything recurring.

## Choosing providers

`providers` lists who to ask, in order. The next one is asked when a provider has no key, rejects its key, is out of credit, is rate limited, is too slow, fails, or has reached its daily limit. A provider that answers with nothing found has answered: the search ends there and `results` is empty. Give one provider to rule out fallback.

| Provider | Page text (`content: "page"`) | `depth: "thorough"` | Site filters |
|---|---|---|---|
| `tavily` | Yes | Advanced search, 2 credits instead of 1 | Sent to the provider |
| `exa` | Yes | No effect | Sent to the provider |
| `serper` | No, excerpts only | No effect | `site:` in the query, then checked here |
| `brave` | No, excerpts only | No effect | `site:` in the query, then checked here |

Each result says in `textKind` whether its `text` is the page or an excerpt. Links, images, tags and page code are taken out before `maxContentCharacters` (at most 20,000) is applied, so the limit counts readable text. With Serper and Brave, `excludeDomains` removes results after the search, so fewer than `maxResults` may come back.

`attempts` reports every provider in turn: its status, whose key was used, how long it took, and its `cost`: credits for Tavily and Serper, US dollars for Exa, one request for Brave. `cost` is null when a call failed or the provider did not say. When none answers, the response is HTTP 503 with code `search_unavailable`, and `retryable` is false if trying again cannot help (for example, no keys).

`timeoutMs` covers the whole search. While another provider is still available, one provider may use half the time left. Set the caller's own timeout a little above it.

## What is kept

SourceFoundry writes neither the query nor the results to its database or its logs, and does not return a provider's error text, which can repeat the query. It keeps one number: calls per tenant, provider and day.

The provider that is asked does receive the query, and its own retention terms apply. Exa team owners can turn on zero data retention in the dashboard; Brave offers it on enterprise plans. Check your provider before searching for people.

## Keys and limits

- A tenant's own key is used when it has stored one; otherwise the installation's key. `"providerKeys": "tenant"` rules out the installation's.
- Autonomous workspaces, which anyone may create, search only on their own keys.
- `SOURCEFOUNDRY_SEARCH_MAX_CALLS_PER_DAY` (default 100) limits calls to each provider on the installation's keys, across all tenants, per UTC day. Failed calls count.
- `SOURCEFOUNDRY_SELF_SERVICE_MAX_SEARCH_CALLS_PER_TENANT_PER_DAY` (default 200) limits each autonomous workspace per provider.
- `SOURCEFOUNDRY_SEARCH_PROVIDERS` sets the order used when a request names no providers.
- Provider keys must be in the API's environment, not only the worker's.
