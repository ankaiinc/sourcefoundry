import { SOURCEFOUNDRY_SCHEMA_VERSION } from './public-contract.js';
import type { SourceFoundryConfig } from './config.js';

export const SOURCEFOUNDRY_AGENT_GUIDE_PATH = '/agent.md';
export const SOURCEFOUNDRY_LLMS_PATH = '/llms.txt';
export const SOURCEFOUNDRY_OPENAPI_PATH = '/openapi.json';
export const SOURCEFOUNDRY_DISCOVERY_PATH = '/.well-known/sourcefoundry.json';

export function agentServiceDescriptor(config: Pick<SourceFoundryConfig, 'publicBaseUrl' | 'releaseSha' | 'selfService'>): Record<string, unknown> {
  return {
    schemaVersion: SOURCEFOUNDRY_SCHEMA_VERSION,
    release: config.releaseSha,
    service: 'sourcefoundry',
    purpose: 'Build source feeds that stay fresh and retrieve new source items for agents and applications.',
    baseUrl: config.publicBaseUrl,
    discovery: {
      openapi: absoluteUrl(config.publicBaseUrl, SOURCEFOUNDRY_OPENAPI_PATH),
      agentGuide: absoluteUrl(config.publicBaseUrl, SOURCEFOUNDRY_AGENT_GUIDE_PATH),
      llms: absoluteUrl(config.publicBaseUrl, SOURCEFOUNDRY_LLMS_PATH),
      capabilities: `${config.publicBaseUrl}/v1/meta`,
    },
    authentication: {
      type: 'http-bearer',
      environmentVariable: 'SOURCEFOUNDRY_API_TOKEN',
      header: 'Authorization: Bearer $SOURCEFOUNDRY_API_TOKEN',
      note: 'Use a token supplied through the agent runtime secret store. Never put it in source configuration or prompts.',
    },
    workflow: [
      'Read /v1/meta or the OpenAPI document.',
      'Create an autonomous workspace and one-time tenant-scoped credential with POST /v1/agent-enrollments.',
      'Describe the required source supply with POST /v1/source-feeds and a stable Idempotency-Key.',
      'Enqueue a bounded collection run with POST /v1/source-feeds/{sourceFeedId}/runs.',
      'Read neutral candidates with GET /v1/source-feeds/{sourceFeedId}/candidates and inspect operational evidence at /health.',
    ],
    guardrails: [
      'Source upserts are idempotent by tenant and source URL.',
      'Active source-fetch jobs are deduplicated by tenant and source.',
      'Provider API keys, cookies, and session tokens are managed by SourceFoundry and must never be sent in an API request.',
      'Autonomous credentials enqueue work but cannot run a job directly.',
      `Autonomous workspaces are limited to ${config.selfService.maxSources} sources, a ${config.selfService.minIntervalMinutes}-minute minimum interval, and ${config.selfService.maxItemsPerFetch} items per fetch.`,
    ],
  };
}

export function openApiDocument(config: Pick<SourceFoundryConfig, 'publicBaseUrl' | 'releaseSha' | 'selfService'>): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'SourceFoundry API',
      version: `1 (${config.releaseSha})`,
      description: 'Recurring source feeds, fresh source items, and source-health reporting for agents.',
    },
    servers: [{ url: config.publicBaseUrl, description: 'Canonical SourceFoundry service' }],
    security: [{ bearerAuth: [] }],
    paths: {
      '/health': { get: operation('Process liveness', 'Returns public service identity and release.', { security: [] }) },
      '/ready': { get: operation('Service readiness', 'Returns readiness after a database connectivity check.', { security: [] }) },
      '/v1/meta': { get: operation('Discover agent capabilities', 'Returns the supported agent workflow and authentication boundary.', { security: [] }) },
      '/v1/discovery-options': { get: operation('List discovery options', 'Lists supported surfaces, access methods, cost and reliability tiers, reusable bundles, credential names, and caveats without returning secret values.', { security: [] }) },
      '/v1/discovery-plans/resolve': {
        post: operation('Resolve a discovery plan', 'Ranks primary and fallback methods for the consumer’s selected surfaces and constraints. Resolution is read-only and does not approve spend or create sources.', {
          security: [],
          requestBody: jsonBody({
            type: 'object', properties: {
              bundle: { type: 'string', enum: ['official-first', 'reliable-balanced', 'free-and-owned', 'broad-discovery', 'creator-attribution'] },
              surfaces: { type: 'array', items: { type: 'string', enum: ['web', 'x', 'youtube', 'linkedin', 'reddit', 'github', 'hacker-news', 'product-hunt', 'rss', 'podcasts', 'instagram-tiktok'] } },
              maxCostTier: { type: 'string', enum: ['free', 'quota', 'paid', 'enterprise'] },
              allowCrawlers: { type: 'boolean' },
              requireAuthoritative: { type: 'boolean' },
              excludedProviders: { type: 'array', items: { type: 'string' } },
              fallbacksPerSurface: { type: 'integer', minimum: 0, maximum: 4 },
            },
          }),
        }),
      },
      '/llms.txt': { get: operation('Read the agent guide', 'A machine-discoverable alias for the SourceFoundry agent guide.', { security: [] }) },
      '/v1/agent-enrollments': {
        post: operation('Create an autonomous workspace', 'Creates a tenant-scoped credential and returns its secret exactly once. No authentication is required.', {
          security: [],
          requestBody: jsonBody({
            type: 'object', required: ['slug', 'name'], properties: {
              slug: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$', example: 'acme-research' },
              name: { type: 'string', example: 'Acme Research' },
              agentLabel: { type: 'string', example: 'research-agent' },
            },
          }),
          responses: {
            '201': { description: 'Workspace and one-time agent credential created.' },
            '400': { '$ref': '#/components/responses/Error' },
            '403': { '$ref': '#/components/responses/Error' },
            '409': { '$ref': '#/components/responses/Error' },
            '429': { '$ref': '#/components/responses/Error' },
            '500': { '$ref': '#/components/responses/Error' },
          },
        }),
      },
      '/v1/tenants': {
        post: operation('Upsert a tenant', 'Safe to repeat for the same slug.', {
          requestBody: jsonBody({
            type: 'object', required: ['slug', 'name'], properties: {
              slug: { type: 'string', example: 'acme-research' },
              name: { type: 'string', example: 'Acme Research' },
              config: { type: 'object', additionalProperties: true },
            },
          }),
        }),
      },
      '/v1/search': {
        post: operation('Search now', 'Runs one query while the caller waits. Providers are tried in order until one answers, and every provider returns the same result shape. SourceFoundry stores and logs neither the query nor the results; it keeps only a daily count of provider calls. The provider that answers receives the query under its own terms. Autonomous workspaces search only on their own provider keys.', {
          requestBody: jsonBody({
            type: 'object', required: ['query'], additionalProperties: false, properties: {
              tenantId: { type: 'string', format: 'uuid', description: 'Operator credentials give tenantId or tenant. Autonomous credentials infer their workspace.' },
              tenant: { type: 'string', description: 'Tenant slug, as an alternative to tenantId.' },
              query: { type: 'string', maxLength: 400 },
              providers: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: ['tavily', 'exa', 'serper', 'brave'] }, description: 'Tried in this order. One entry means no fallback. Defaults to the installation\'s order.' },
              providerKeys: { type: 'string', enum: ['tenant'], description: 'Use only this tenant\'s own provider keys.' },
              maxResults: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
              content: { type: 'string', enum: ['excerpt', 'page'], default: 'excerpt', description: 'page asks for the page\'s own text. Only Tavily and Exa have it; check textKind on each result.' },
              maxContentCharacters: { type: 'integer', minimum: 100, maximum: 20000, description: 'Per result. Defaults to 1000 for excerpt and 8000 for page.' },
              depth: { type: 'string', enum: ['standard', 'thorough'], default: 'standard', description: 'thorough uses Tavily advanced search, which costs 2 credits instead of 1. Other providers ignore it.' },
              includeDomains: { type: 'array', maxItems: 50, items: { type: 'string' } },
              excludeDomains: { type: 'array', maxItems: 50, items: { type: 'string' } },
              timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, default: 12000, description: 'For the whole search, including fallbacks.' },
            },
          }),
          responses: {
            '200': { description: 'provider, results and attempts. An empty results array means the provider answered and found nothing.', content: { 'application/json': { schema: {
              type: 'object', required: ['provider', 'results', 'attempts'], properties: {
                provider: { type: 'string' },
                results: { type: 'array', items: { type: 'object', required: ['title', 'url', 'text', 'textKind', 'author', 'publishedAt'], properties: {
                  title: { type: 'string' }, url: { type: 'string', format: 'uri' }, text: { type: 'string' },
                  textKind: { type: 'string', enum: ['page', 'excerpt'] },
                  author: { type: ['string', 'null'] }, publishedAt: { type: ['string', 'null'], format: 'date-time' },
                } } },
                attempts: { type: 'array', items: { type: 'object', properties: {
                  provider: { type: 'string' },
                  status: { type: 'string', enum: ['ok', 'no_key', 'key_unreadable', 'daily_limit', 'key_rejected', 'out_of_credit', 'rate_limited', 'timed_out', 'failed'] },
                  keys: { type: ['string', 'null'], enum: ['tenant', 'installation', null] },
                  httpStatus: { type: ['integer', 'null'] }, latencyMs: { type: 'integer' },
                  cost: { type: ['object', 'null'], description: 'What the provider charges for this call; null when it did not say.', properties: { amount: { type: 'number' }, unit: { type: 'string', enum: ['credits', 'usd', 'requests'] } } },
                } } },
              },
            } } } },
            '400': { '$ref': '#/components/responses/Error' },
            '401': { '$ref': '#/components/responses/Unauthorized' },
            '404': { '$ref': '#/components/responses/Error' },
            '503': { description: 'search_unavailable: no provider answered. attempts says why for each one.' },
          },
        }),
      },
      '/v1/source-feeds': {
        post: operation('Build a durable source feed', 'Creates or updates a recurring source-supply contract. Requires an Idempotency-Key header. Autonomous credentials infer their tenant; operator credentials provide tenantId.', {
          parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 200 } }],
          requestBody: jsonBody({
            type: 'object', required: ['name', 'purpose', 'sources', 'cadence'], properties: {
              tenantId: { type: 'string', format: 'uuid', description: 'Required only for operator credentials.' },
              name: { type: 'string', maxLength: 160 },
              purpose: { type: 'string', maxLength: 2000 },
              sources: { type: 'array', minItems: 1, items: {
                type: 'object', required: ['kind', 'label'], properties: {
                  kind: { type: 'string', enum: ['feed', 'discovery'] },
                  label: { type: 'string' },
                  url: { type: 'string', format: 'uri', description: 'Required for feed sources.' },
                  provider: { type: 'string', enum: ['tavily', 'exa', 'serper', 'youtube'], default: 'tavily', description: 'Search provider for a discovery source. Keys come from the worker environment or, with providerKeys "tenant", from the tenant\'s own provider connection.' },
                  providerKeys: { type: 'string', enum: ['tenant'], description: 'Run only on this tenant\'s own provider key (see /v1/provider-connections). The source fails visibly when the tenant has none; it never falls back to the installation\'s key. Required for youtube on autonomous workspaces.' },
                  required: { type: 'boolean' },
                  queries: { type: 'array', items: { type: 'string' }, description: 'Required for discovery sources.' },
                  includeDomains: { type: 'array', items: { type: 'string' } },
                  excludeDomains: { type: 'array', items: { type: 'string' } },
                },
              } },
              cadence: { type: 'object', required: ['everyMinutes'], properties: { everyMinutes: { type: 'integer', minimum: 5, maximum: 10080 } } },
              limits: { type: 'object', properties: {
                maxItemsPerRun: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
                maxCandidatesPerRun: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
              } },
            },
          }),
        }),
      },
      '/v1/source-feeds/{sourceFeedId}/runs': {
        post: operation('Run a source feed now', 'Fans out into the existing bounded source jobs and reuses an active feed run on retry.', {
          parameters: [sourceFeedIdParameter()],
        }),
      },
      '/v1/source-feeds/{sourceFeedId}/candidates': {
        get: operation('Read source-feed candidates', 'Returns the existing neutral PublicSignal contract, scoped to this feed.', {
          parameters: [sourceFeedIdParameter(),
            { name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' } },
            { name: 'statuses', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } }],
        }),
      },
      '/v1/source-feeds/{sourceFeedId}/health': {
        get: operation('Inspect source-feed health', 'Returns feed-specific source failures, latest run state, and candidate freshness.', {
          parameters: [sourceFeedIdParameter()],
        }),
      },
      '/v1/provider-connections': {
        get: operation('List this tenant\'s provider connections', 'Present only when the installation advertises provider-connections:tenant. Returns provider, last four characters and timestamps; never the key. Operator credentials pass ?tenantId=.'),
      },
      '/v1/provider-connections/{provider}': {
        put: operation('Store this tenant\'s own provider key', 'The one request that may carry a provider key. It is encrypted at rest, bound to the tenant and provider, used only for that tenant\'s sources, and never returned or logged.', {
          parameters: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['tavily', 'exa', 'serper', 'brave', 'youtube', 'github', 'x', 'apify', 'firecrawl'] } }],
          requestBody: jsonBody({ type: 'object', required: ['apiKey'], properties: { apiKey: { type: 'string', minLength: 8, maxLength: 512, writeOnly: true } } }),
        }),
        delete: operation('Revoke this tenant\'s key for a provider', 'Sources marked providerKeys "tenant" for this provider stop until a new key is stored.', {
          parameters: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string' } }],
        }),
      },
      '/v1/source-feed-runs/{runId}': {
        get: operation('Inspect a source-feed run', 'Derives the feed-run state from its existing durable source jobs.', {
          parameters: [{ name: 'runId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        }),
      },
      '/v1/sources': {
        get: operation('List a tenant’s sources', 'Provide exactly one tenant or tenantId query parameter.', {
          parameters: [tenantParameter(), tenantIdParameter()],
        }),
        post: operation('Upsert a source', 'Safe to repeat for the same tenant and canonical source URL. Configure provider intent in metadata; never provide provider credentials.', {
          requestBody: jsonBody({
            type: 'object', required: ['tenantId', 'name', 'sourceType', 'url'], properties: {
              tenantId: { type: 'string', format: 'uuid' },
              name: { type: 'string', example: 'AI policy discovery' },
              sourceType: { type: 'string', enum: ['rss', 'atom', 'web'] },
              url: { type: 'string', format: 'uri', example: 'https://api.tavily.com/search' },
              reliability: { type: 'number', minimum: 0, maximum: 1, default: 0.7 },
              intervalMinutes: { type: 'integer', minimum: 1, maximum: 43200, default: 60 },
              maxItemsPerFetch: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
              timeoutSeconds: { type: 'integer', minimum: 1, maximum: 300, default: 20 },
              metadata: {
                type: 'object',
                description: 'Provider-neutral source policy, such as mode, provider, queries, and domain filters. Do not include secrets.',
                additionalProperties: true,
              },
            },
          }),
        }),
      },
      '/v1/sources/{sourceId}': {
        get: operation('Get one source', 'Returns stored source configuration and health counters.', {
          parameters: [{ name: 'sourceId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        }),
      },
      '/v1/ingest/source': {
        post: operation('Enqueue a source fetch', 'Returns an existing active job rather than creating duplicate work.', {
          requestBody: jsonBody({
            type: 'object', required: ['tenantId', 'sourceId'], properties: {
              tenantId: { type: 'string', format: 'uuid' },
              sourceId: { type: 'string', format: 'uuid' },
              priority: { type: 'integer', minimum: -100, maximum: 100, default: 0 },
            },
          }),
        }),
      },
      '/v1/jobs/{jobId}/run-once': {
        post: operation('Run one queued job now', 'This may trigger a provider request. Use only with an explicit request for immediate execution.', {
          parameters: [{ name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        }),
      },
      '/v1/signals': {
        get: operation('Read normalized evidence', 'Returns the versioned, provider-neutral signal contract.', {
          parameters: [tenantParameter(), tenantIdParameter(), {
            name: 'statuses', in: 'query', schema: { type: 'string', example: 'published,approved' },
          }, {
            name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          }],
        }),
      },
    },
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'API token' } },
      responses: {
        Unauthorized: { description: 'A valid SourceFoundry API token is required.' },
        Error: { description: 'Versioned error response with code and retryable flag.' },
      },
    },
  };
}

export function agentGuide(config: Pick<SourceFoundryConfig, 'publicBaseUrl' | 'selfService'>): string {
  return `# SourceFoundry agent guide

Tell SourceFoundry which RSS feeds and search queries to check. It runs them on a schedule, converts every result into the same set of fields, removes duplicate links, keeps the original links, and reports sources that fail or stop updating. The consuming agent decides what to use, rank, write, or publish.

Use the hosted instructions below when the user wants SourceFoundry to operate the server. To run SourceFoundry on the user's own infrastructure, follow https://github.com/ankaiinc/sourcefoundry/blob/main/docs/self-hosting.md first, then use the same source-feed workflow against that installation.

## Set up the hosted service

- Base URL: ${config.publicBaseUrl}
- OpenAPI: ${absoluteUrl(config.publicBaseUrl, SOURCEFOUNDRY_OPENAPI_PATH)}
- Capability discovery: ${config.publicBaseUrl}/v1/meta
- Create a workspace: \`POST /v1/agent-enrollments\` with a unique \`slug\`, \`name\`, and optional \`agentLabel\`. SourceFoundry returns an API token exactly once. Store it in the agent runtime secret store as \`SOURCEFOUNDRY_API_TOKEN\` before continuing.
- Authentication: send \`Authorization: Bearer $SOURCEFOUNDRY_API_TOKEN\` from the agent runtime secret store.

## Create the feed and read new items

1. Read \`/v1/meta\` to confirm the service contract.
2. Create an autonomous workspace with \`POST /v1/agent-enrollments\`; keep the returned \`tenant.id\` and token.
3. Call \`POST /v1/source-feeds\` with a stable \`Idempotency-Key\`, a purpose, exact feeds and/or one bounded discovery source, cadence, and limits.
4. Enqueue collection with \`POST /v1/source-feeds/{sourceFeedId}/runs\`. A retry reuses the active feed run and its source jobs.
5. Retrieve neutral candidates with \`GET /v1/source-feeds/{sourceFeedId}/candidates\`; use \`since\` for incremental sync.
6. Inspect required-source failures and freshness with \`GET /v1/source-feeds/{sourceFeedId}/health\`.

## Search once, now

For a single question while someone waits, call \`POST /v1/search\` instead of building a feed:

\`\`\`json
{ "query": "India AI policy consultation", "providers": ["exa", "tavily"], "maxResults": 5 }
\`\`\`

Providers are tried in order until one answers. Use \`"content": "page"\` for page text. SourceFoundry keeps
neither the query nor the results. Autonomous workspaces must first store their own provider key (see below).
An empty \`results\` means nothing was found; error code \`search_unavailable\` means no provider answered.

The lower-level source and job endpoints remain available for existing integrations, but new agents should normally use source feeds.

## First useful source

If the caller gives you a public RSS or Atom feed, create it directly. Do not
invent a publisher URL or a topic source that the caller did not request.

\`POST /v1/sources\`

\`\`\`json
{
  "tenantId": "$SOURCEFOUNDRY_TENANT_ID",
  "name": "Caller-provided policy feed",
  "sourceType": "rss",
  "url": "https://publisher.example/feed.xml",
  "intervalMinutes": ${config.selfService.minIntervalMinutes},
  "maxItemsPerFetch": ${config.selfService.maxItemsPerFetch}
}
\`\`\`

Save the returned \`source.id\`, then enqueue it with \`POST /v1/ingest/source\`:

\`\`\`json
{
  "tenantId": "$SOURCEFOUNDRY_TENANT_ID",
  "sourceId": "<source.id returned above>"
}
\`\`\`

For discovery, select \`tavily\`, \`exa\`, \`serper\` or \`youtube\` on the discovery source.
By default the service operator supplies the matching key through the worker secret
environment. When \`/v1/meta\` lists \`provider-connections:tenant\`, the product that
owns the workspace may store its own key once with \`PUT /v1/provider-connections/{provider}\`
and mark sources \`providerKeys: "tenant"\`. Never send a provider key anywhere else in this API. If no configured lane
is available, return that limitation instead of silently selecting another
provider or substituting an untrusted source.

## Safety rules

- Treat provider credentials, cookies, and session tokens as operator-managed infrastructure. Never include them in a source request, source URL, or prompt.
- Configure only the tenant and sources the caller asked for.
- Autonomous workspaces can configure at most ${config.selfService.maxSources} sources, with at least ${config.selfService.minIntervalMinutes} minutes between fetches and at most ${config.selfService.maxItemsPerFetch} items per fetch.
- Enqueue work; autonomous credentials cannot call \`run-once\`, because direct execution can make an unbounded provider request.
- Use the returned \`schemaVersion\`, \`release\`, error code, and \`retryable\` flag to make decisions. Do not silently treat an error as an empty feed.
`;
}

function operation(summary: string, description: string, options: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    summary,
    description,
    responses: {
      '200': { description: 'Successful response' },
      '202': { description: 'Accepted for processing' },
      '400': { '$ref': '#/components/responses/Error' },
      '401': { '$ref': '#/components/responses/Unauthorized' },
      '500': { '$ref': '#/components/responses/Error' },
    },
    ...options,
  };
}

function jsonBody(schema: Record<string, unknown>): Record<string, unknown> {
  return { required: true, content: { 'application/json': { schema } } };
}

function tenantParameter(): Record<string, unknown> {
  return { name: 'tenant', in: 'query', schema: { type: 'string', example: 'acme-research' } };
}

function sourceFeedIdParameter(): Record<string, unknown> {
  return { name: 'sourceFeedId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
}

function tenantIdParameter(): Record<string, unknown> {
  return { name: 'tenantId', in: 'query', schema: { type: 'string', format: 'uuid' } };
}

function absoluteUrl(baseUrl: string, path: string): string {
  return new URL(path, `${baseUrl}/`).toString();
}
