/**
 * Instant search: one request, one answer, whichever provider can give it. The caller waits, so every provider gets a
 * bounded share of the time and the next one is tried when it fails. Queries and results may be about a person:
 * nothing in this file stores or logs them. Only a daily count of provider calls is kept (see reserveSearchCall).
 */
import { fetchDiscoveryEntries } from './ingest/discovery.js';
import { pageText } from './page-text.js';
import { decryptProviderKey, PROVIDER_KEY_NAMES, type StoredProviderConnection } from './provider-keys.js';
import type { SignalRepository } from './repository.js';
import type { JsonRecord, SourceEntry } from './types.js';

export const INSTANT_SEARCH_CAPABILITY = 'search:instant';

/** Every provider instant search can use, in default order. `pages`: it can return the page's text, not only an excerpt. */
const PROVIDERS = {
  tavily: { url: 'https://api.tavily.com/search', pages: true, answered: ['results'] },
  exa: { url: 'https://api.exa.ai/search', pages: true, answered: ['results'] },
  serper: { url: 'https://google.serper.dev/search', pages: false, answered: ['organic', 'searchParameters'] },
  brave: { url: 'https://api.search.brave.com/res/v1/web/search', pages: false, answered: ['web', 'query'] },
} as const;
export type SearchProvider = keyof typeof PROVIDERS;
export const SEARCH_PROVIDERS = Object.keys(PROVIDERS) as SearchProvider[];

export interface SearchRequest {
  query: string;
  /** Tried in this order until one answers. One entry means no fallback. */
  providers: SearchProvider[];
  tenantKeysOnly: boolean;
  maxResults: number;
  content: 'excerpt' | 'page';
  maxContentCharacters: number;
  depth: 'standard' | 'thorough';
  includeDomains: string[];
  excludeDomains: string[];
  timeoutMs: number;
}

export type SearchAttemptStatus = 'ok' | 'no_key' | 'key_unreadable' | 'daily_limit' | 'key_rejected' | 'out_of_credit' | 'rate_limited' | 'timed_out' | 'failed';
export interface SearchAttempt {
  provider: SearchProvider;
  status: SearchAttemptStatus;
  keys: 'tenant' | 'installation' | null;
  httpStatus: number | null;
  latencyMs: number;
  /** What the provider charges for this call, or null when it did not say. */
  cost: { amount: number; unit: 'credits' | 'usd' | 'requests' } | null;
}
export interface SearchResult {
  title: string;
  url: string;
  text: string;
  /** What `text` holds: the page's own text, or the provider's excerpt of it. */
  textKind: 'page' | 'excerpt';
  author: string | null;
  publishedAt: string | null;
}
export type SearchOutcome =
  | { ok: true; provider: SearchProvider; results: SearchResult[]; attempts: SearchAttempt[] }
  | { ok: false; retryable: boolean; attempts: SearchAttempt[] };

const FIELDS = ['tenant', 'tenantId', 'query', 'providers', 'providerKeys', 'maxResults', 'content', 'maxContentCharacters', 'depth', 'includeDomains', 'excludeDomains', 'timeoutMs'];

/** Throws an Error whose message is safe to return: it never repeats the query. */
export function parseSearchRequest(body: JsonRecord, defaultProviders: readonly SearchProvider[]): SearchRequest {
  // An unknown field is refused, so a misspelled limit or filter cannot be ignored silently.
  if (Object.keys(body).some((key) => !FIELDS.includes(key))) throw new Error(`search accepts only ${FIELDS.join(', ')}`);
  const query = typeof body.query === 'string' ? body.query.replace(/\s+/g, ' ').trim() : '';
  if (!query || query.length > 400) throw new Error('query is required and must be at most 400 characters');
  if (body.providerKeys !== undefined && body.providerKeys !== 'tenant') throw new Error('providerKeys may only be "tenant"');
  const content = oneOf(body.content, 'content', ['excerpt', 'page']);
  return {
    query,
    providers: body.providers === undefined ? [...defaultProviders] : searchProviders(body.providers, 'providers'),
    tenantKeysOnly: body.providerKeys === 'tenant',
    maxResults: integer(body.maxResults, 'maxResults', 1, 10, 5),
    content,
    maxContentCharacters: integer(body.maxContentCharacters, 'maxContentCharacters', 100, 20_000, content === 'page' ? 8_000 : 1_000),
    depth: oneOf(body.depth, 'depth', ['standard', 'thorough']),
    includeDomains: domains(body.includeDomains, 'includeDomains'),
    excludeDomains: domains(body.excludeDomains, 'excludeDomains'),
    timeoutMs: integer(body.timeoutMs, 'timeoutMs', 1_000, 30_000, 12_000),
  };
}

export function searchProviders(value: unknown, field: string): SearchProvider[] {
  if (!Array.isArray(value) || value.length === 0 || new Set(value).size !== value.length
    || value.some((entry) => typeof entry !== 'string' || !Object.hasOwn(PROVIDERS, entry))) {
    throw new Error(`${field} must list one or more of ${SEARCH_PROVIDERS.join(', ')}, each once`);
  }
  return value as SearchProvider[];
}

export async function runSearch(request: SearchRequest, context: {
  tenantId: string;
  repo: Pick<SignalRepository, 'listStoredProviderConnections' | 'reserveSearchCall'>;
  master: Buffer | null;
  installation: Record<string, string | undefined>;
  dailyLimit: { installation: number; tenant: number | null };
  signal: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<SearchOutcome> {
  const deadline = Date.now() + request.timeoutMs;
  const connections = await context.repo.listStoredProviderConnections(context.tenantId);
  const attempts: SearchAttempt[] = [];
  const plan = request.providers.map((provider) => ({ provider, key: keyFor(provider, request.tenantKeysOnly, connections, context) }));

  for (const [index, { provider, key }] of plan.entries()) {
    const attempt: SearchAttempt = { provider, status: 'failed', keys: key.keys, httpStatus: null, latencyMs: 0, cost: null };
    attempts.push(attempt);
    if (!key.value) {
      attempt.status = key.keys ? 'key_unreadable' : 'no_key';
      continue;
    }
    const remaining = deadline - Date.now();
    if (context.signal.aborted || remaining <= 0) {
      attempt.status = 'timed_out';
      continue;
    }
    const limit = key.keys === 'tenant' ? context.dailyLimit.tenant : context.dailyLimit.installation;
    if (!await context.repo.reserveSearchCall({ tenantId: context.tenantId, provider, keys: key.keys!, limit })) {
      attempt.status = 'daily_limit';
      continue;
    }
    // A slow provider may use half of what is left, so there is time to ask the next one.
    const another = plan.slice(index + 1).some((next) => next.key.value);
    const timeout = AbortSignal.timeout(another ? Math.ceil(remaining / 2) : remaining);
    const started = Date.now();
    try {
      const results = await searchProvider(request, provider, key.value, AbortSignal.any([timeout, context.signal]), attempt, context.fetchFn ?? fetch);
      attempt.status = 'ok';
      return { ok: true, provider, results, attempts };
    } catch {
      // The provider's own error is dropped on purpose: it can repeat the query.
      attempt.status = timeout.aborted || context.signal.aborted ? 'timed_out' : failureStatus(attempt.httpStatus);
    } finally {
      attempt.latencyMs = Date.now() - started;
    }
  }
  return { ok: false, attempts, retryable: attempts.some(({ status }) => status === 'timed_out' || status === 'rate_limited' || status === 'failed') };
}

function keyFor(
  provider: SearchProvider,
  tenantKeysOnly: boolean,
  connections: readonly StoredProviderConnection[],
  context: { tenantId: string; master: Buffer | null; installation: Record<string, string | undefined> },
): { keys: SearchAttempt['keys']; value: string } {
  const own = connections.find((connection) => connection.provider === provider);
  if (own) {
    // A stored key that cannot be read never falls back to the installation's account.
    try {
      return { keys: 'tenant', value: context.master ? decryptProviderKey(context.master, context.tenantId, provider, own) : '' };
    } catch {
      return { keys: 'tenant', value: '' };
    }
  }
  const value = tenantKeysOnly ? '' : context.installation[PROVIDER_KEY_NAMES[provider]]?.trim() ?? '';
  return value ? { keys: 'installation', value } : { keys: null, value: '' };
}

async function searchProvider(
  request: SearchRequest,
  provider: SearchProvider,
  key: string,
  signal: AbortSignal,
  attempt: SearchAttempt,
  fetchFn: typeof fetch,
): Promise<SearchResult[]> {
  const { url, pages, answered } = PROVIDERS[provider];
  const wantsPage = request.content === 'page' && pages;
  // Serper and Brave have no domain field, so the allowed sites go into the query.
  const sites = !pages && request.includeDomains.length ? ` (${request.includeDomains.map((domain) => `site:${domain}`).join(' OR ')})` : '';
  const { entries } = await fetchDiscoveryEntries({
    id: 'instant-search', tenantId: 'instant-search', name: 'Instant search', sourceType: 'web', url,
    enabled: true, reliability: 1, intervalMinutes: 0, failureCount: 0,
    maxItemsPerFetch: request.maxResults,
    timeoutSeconds: Math.ceil(request.timeoutMs / 1000),
    metadata: {
      provider,
      max_results_per_query: request.maxResults,
      safe_search: true,
      topic: 'general',
      search_depth: request.depth === 'thorough' ? 'advanced' : 'basic',
      include_raw_content: wantsPage,
      category: 'general',
      search_type: 'auto',
      // Links and page code are removed afterwards, so a page needs room to spare.
      max_content_characters: wantsPage ? request.maxContentCharacters * 3 : request.maxContentCharacters,
      include_domains: request.includeDomains,
      exclude_domains: request.excludeDomains,
    },
  }, async (input, init) => {
    // Keys travel in custom headers or the body, which a followed redirect would carry to another host.
    const response = await fetchFn(input, { ...init, redirect: 'error' });
    attempt.httpStatus = response.status;
    if (!response.ok) return response;
    const body = await response.json() as unknown;
    // "Found nothing" is an answer; a reply in a shape we do not know is a failure.
    if (!body || typeof body !== 'object' || !answered.some((field) => Object.hasOwn(body, field))) throw new Error('unrecognised provider response');
    attempt.cost = callCost(provider, request, body as JsonRecord);
    return Response.json(body);
  }, signal, [request.query + sites], { [PROVIDER_KEY_NAMES[provider]]: key });

  return entries.filter(({ url: link }) => allowed(link, request)).map((entry) => {
    const page = wantsPage && hasPageText(entry, provider) ? pageText(entry.summary) : '';
    // A page that was only images and links still has the provider's excerpt.
    const excerpt = (entry.raw.raw as JsonRecord | undefined)?.content;
    return {
      title: pageText(entry.title),
      url: entry.url,
      text: (page || pageText(typeof excerpt === 'string' ? excerpt : entry.summary)).slice(0, request.maxContentCharacters),
      textKind: page ? 'page' : 'excerpt',
      author: entry.author || null,
      publishedAt: entry.publishedAt,
    };
  });
}

function callCost(provider: SearchProvider, request: SearchRequest, body: JsonRecord): SearchAttempt['cost'] {
  // Tavily's published price; its reply does not carry one.
  if (provider === 'tavily') return { amount: request.depth === 'thorough' ? 2 : 1, unit: 'credits' };
  if (provider === 'brave') return { amount: 1, unit: 'requests' };
  const amount = provider === 'exa' ? (body.costDollars as JsonRecord | undefined)?.total : body.credits;
  return typeof amount === 'number' && Number.isFinite(amount) ? { amount, unit: provider === 'exa' ? 'usd' : 'credits' } : null;
}

/** Tavily returns only its excerpt when it could not read the page. */
function hasPageText(entry: SourceEntry, provider: SearchProvider): boolean {
  const item = entry.raw.raw as JsonRecord | undefined;
  const text = provider === 'tavily' ? item?.raw_content : item?.text;
  return typeof text === 'string' && text.trim().length > 0;
}

function failureStatus(httpStatus: number | null): SearchAttemptStatus {
  if (httpStatus === 401 || httpStatus === 403) return 'key_rejected';
  // 432 and 433 are Tavily's plan and pay-as-you-go limits.
  if (httpStatus === 402 || httpStatus === 432 || httpStatus === 433) return 'out_of_credit';
  if (httpStatus === 429) return 'rate_limited';
  return 'failed';
}

function allowed(link: string, request: SearchRequest): boolean {
  if (!URL.canParse(link)) return false;
  const { protocol, hostname } = new URL(link);
  const on = (domain: string) => hostname === domain || hostname.endsWith(`.${domain}`);
  return /^https?:$/.test(protocol) && !request.excludeDomains.some(on) && (!request.includeDomains.length || request.includeDomains.some(on));
}

function integer(value: unknown, field: string, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${field} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

/** The first choice is the default. */
function oneOf<T extends string>(value: unknown, field: string, choices: readonly [T, ...T[]]): T {
  if (value === undefined) return choices[0];
  const choice = choices.find((entry) => entry === value);
  if (!choice) throw new Error(`${field} must be ${choices.join(' or ')}`);
  return choice;
}

function domains(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  const list = Array.isArray(value) ? value.map((entry) => typeof entry === 'string' ? entry.trim().toLowerCase() : '') : [''];
  if (list.length > 50 || list.some((entry) => !/^(?=.{4,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(entry))) {
    throw new Error(`${field} must be at most 50 domain names, such as example.com`);
  }
  return [...new Set(list)];
}
