import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageText } from '../src/page-text.js';
import { encryptProviderKey } from '../src/provider-keys.js';
import { parseSearchRequest, runSearch, SEARCH_PROVIDERS } from '../src/search.js';
import { MemorySignalRepository } from '../src/testing/memory-repository.js';
import type { JsonRecord } from '../src/types.js';

const QUERY = '"Asha Rao" Tillpoint';
const master = randomBytes(32);
const installation = { TAVILY_API_KEY: 'inst-tavily', EXA_API_KEY: 'inst-exa', SERPER_API_KEY: 'inst-serper', BRAVE_SEARCH_API_KEY: 'inst-brave' };
const page = { title: 'Asha Rao', url: 'https://asharao.example/about' };
const replies: Record<string, unknown> = {
  'api.tavily.com': { results: [{ ...page, content: 'Excerpt', raw_content: 'The whole page' }] },
  'api.exa.ai': { results: [{ ...page, text: 'The whole page', author: 'Asha', publishedDate: '2026-01-02T00:00:00.000Z' }] },
  'google.serper.dev': { organic: [{ title: page.title, link: page.url, snippet: 'Excerpt' }] },
  'api.search.brave.com': { web: { results: [{ ...page, description: 'Excerpt' }] } },
};
type Call = { host: string; url: string; init: RequestInit; body: JsonRecord };

function providers(override: Record<string, () => Response | Promise<Response>> = {}) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const { host } = new URL(String(input));
    calls.push({ host, url: String(input), init, body: init.body ? JSON.parse(String(init.body)) as JsonRecord : {} });
    return override[host]?.() ?? Response.json(replies[host]);
  }) as typeof fetch;
  return { calls, fetchFn };
}

async function search(body: JsonRecord, options: Partial<Parameters<typeof runSearch>[1]> & { fetchFn: typeof fetch }) {
  const repo = new MemorySignalRepository();
  const outcome = await runSearch(parseSearchRequest({ query: QUERY, ...body }, SEARCH_PROVIDERS), {
    tenantId: 'tenant-a', repo, master, installation, dailyLimit: { installation: 100, tenant: null }, signal: new AbortController().signal, ...options,
  });
  return { outcome, repo };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('instant search', () => {
  it('returns the same result shape from every provider, on its official endpoint', async () => {
    for (const provider of SEARCH_PROVIDERS) {
      const { fetchFn, calls } = providers();
      const { outcome } = await search({ providers: [provider], content: 'page' }, { fetchFn });
      expect(outcome).toMatchObject({ ok: true, provider, attempts: [{ provider, status: 'ok', keys: 'installation', httpStatus: 200 }] });
      const results = outcome.ok ? outcome.results : [];
      expect(Object.keys(results[0]!)).toEqual(['title', 'url', 'text', 'textKind', 'author', 'publishedAt']);
      const readsPages = provider === 'tavily' || provider === 'exa';
      expect(results[0]).toMatchObject({ ...page, text: readsPages ? 'The whole page' : 'Excerpt', textKind: readsPages ? 'page' : 'excerpt' });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.init.redirect).toBe('error');
    }
  });

  it('asks the next provider when one fails, and says what happened to each', async () => {
    const { fetchFn, calls } = providers({
      'api.tavily.com': () => new Response(`limit for ${QUERY}`, { status: 432 }),
      'api.exa.ai': () => new Response('', { status: 401 }),
      'google.serper.dev': () => Response.json({ unexpected: true }),
    });
    const { outcome } = await search({}, { fetchFn });
    expect(outcome).toMatchObject({ ok: true, provider: 'brave' });
    expect(outcome.attempts.map(({ status }) => status)).toEqual(['out_of_credit', 'key_rejected', 'failed', 'ok']);
    expect(calls).toHaveLength(4);
  });

  it('treats "found nothing" as an answer and spends nothing more', async () => {
    const { fetchFn, calls } = providers({ 'api.tavily.com': () => Response.json({ results: [] }) });
    const { outcome } = await search({}, { fetchFn });
    expect(outcome).toMatchObject({ ok: true, provider: 'tavily', results: [] });
    expect(calls).toHaveLength(1);
  });

  it('leaves time for the next provider when the first one hangs', async () => {
    const hang = (init: RequestInit) => new Promise<Response>((_, reject) => { init.signal!.addEventListener('abort', () => reject(new Error('aborted'))); });
    const { fetchFn } = providers();
    const { outcome } = await search({ providers: ['tavily', 'exa'], timeoutMs: 1_000 }, {
      fetchFn: ((input: string, init: RequestInit) => String(input).includes('tavily') ? hang(init) : fetchFn(input, init)) as typeof fetch,
    });
    expect(outcome).toMatchObject({ ok: true, provider: 'exa' });
    expect(outcome.attempts[0]).toMatchObject({ status: 'timed_out' });
    expect(outcome.attempts[0]!.latencyMs).toBeLessThan(900);
  });

  it('makes no call for a caller who has gone', async () => {
    const { fetchFn, calls } = providers();
    const { outcome, repo } = await search({}, { fetchFn, signal: AbortSignal.abort() });
    expect(outcome.ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect(repo.searchCalls).toHaveLength(0);
  });

  it('keeps and logs nothing about the person', async () => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
    const { fetchFn } = providers({ 'api.tavily.com': () => { throw new Error(`cannot search ${QUERY}`); } });
    const { outcome, repo } = await search({ content: 'page' }, { fetchFn });
    expect(outcome.ok).toBe(true);
    const kept = JSON.stringify(Object.values(repo).map((value) => value instanceof Map ? [...value] : value));
    expect(kept).not.toMatch(/Asha|Tillpoint/);
    expect(repo.searchCalls).toEqual([
      { tenantId: 'tenant-a', provider: 'tavily', keys: 'installation' }, { tenantId: 'tenant-a', provider: 'exa', keys: 'installation' },
    ]);
    expect(JSON.stringify(outcome.attempts)).not.toMatch(/Asha/);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("uses a tenant's own key first, and never the installation's when told not to", async () => {
    const { fetchFn, calls } = providers();
    const repo = new MemorySignalRepository();
    await repo.upsertProviderConnection('tenant-a', 'exa', encryptProviderKey(master, 'tenant-a', 'exa', 'own-exa-key'));
    const { outcome } = await search({ providerKeys: 'tenant' }, { fetchFn, repo });
    expect(outcome.attempts).toMatchObject([{ provider: 'tavily', status: 'no_key', keys: null }, { provider: 'exa', status: 'ok', keys: 'tenant' }]);
    expect(new Headers(calls[0]!.init.headers).get('x-api-key')).toBe('own-exa-key');

    const unreadable = await search({ providers: ['exa'] }, { fetchFn, repo, master: randomBytes(32) });
    expect(unreadable.outcome).toMatchObject({ ok: false, retryable: false, attempts: [{ status: 'key_unreadable' }] });
    expect(calls).toHaveLength(1);
  });

  it("stops at the installation's daily limit, shared by every tenant", async () => {
    const { fetchFn, calls } = providers();
    const repo = new MemorySignalRepository();
    const dailyLimit = { installation: 1, tenant: null };
    await search({ providers: ['tavily'] }, { fetchFn, repo, dailyLimit });
    const second = await search({ providers: ['tavily'] }, { fetchFn, repo, dailyLimit, tenantId: 'tenant-b' });
    expect(second.outcome).toMatchObject({ ok: false, retryable: false, attempts: [{ status: 'daily_limit' }] });
    expect(calls).toHaveLength(1);
  });

  it('keeps to the sites asked for, whatever the provider returns', async () => {
    const { fetchFn, calls } = providers({ 'google.serper.dev': () => Response.json({ organic: [
      { title: 'a', link: 'https://www.good.example/1' }, { title: 'b', link: 'https://notgood.example/2' }, { title: 'c', link: 'https://bad.good.example/3' },
    ] }) });
    const { outcome } = await search({ providers: ['serper'], includeDomains: ['good.example'], excludeDomains: ['bad.good.example'] }, { fetchFn });
    expect(outcome.ok && outcome.results.map(({ title }) => title)).toEqual(['a']);
    expect(calls[0]!.body.q).toBe(`${QUERY} (site:good.example)`);
  });

  it('spends one Tavily credit unless asked to be thorough', async () => {
    const { fetchFn, calls } = providers();
    await search({ providers: ['tavily'] }, { fetchFn });
    await search({ providers: ['tavily'], depth: 'thorough', content: 'page' }, { fetchFn });
    expect(calls[0]!.body).toMatchObject({ search_depth: 'basic', include_raw_content: false, topic: 'general', safe_search: true });
    expect(calls[1]!.body).toMatchObject({ search_depth: 'advanced', include_raw_content: true });
  });

  it('takes links, images and page code out before applying the length limit', async () => {
    const clutter = `<script>var a = "1";</script>${'[![Logo](data:image/png;base64,AAAA)](https://x.example/a_(b)) '.repeat(200)}`;
    const { fetchFn } = providers({ 'api.tavily.com': () => Response.json({ results: [
      { ...page, content: 'Excerpt', raw_content: `${clutter}\n## About\n**Asha Rao** leads [product](https://x.example/p) at Tillpoint &amp; Co.` },
      { ...page, url: 'https://asharao.example/logos', content: 'Excerpt', raw_content: clutter },
    ] }) });
    const { outcome } = await search({ providers: ['tavily'], content: 'page', maxContentCharacters: 100 }, { fetchFn });
    expect(outcome.ok && outcome.results.map(({ text, textKind }) => [text, textKind])).toEqual([
      ['About Asha Rao leads product at Tillpoint & Co.', 'page'], ['Excerpt', 'excerpt'],
    ]);
  });

  it('leaves ordinary text alone and is not slowed by a crafted page', () => {
    expect(pageText('If a < b and c > d, use snake_case [sic] (2019).')).toBe('If a < b and c > d, use snake_case [sic] (2019).');
    const started = Date.now();
    for (const piece of ['<script', '<a ', '[', '![x](', '[x]((', '<!--', '&amp', 'data:image/']) pageText(piece.repeat(100_000));
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reports what each call cost, in the unit the provider charges', async () => {
    const { fetchFn } = providers({
      'api.exa.ai': () => Response.json({ results: [], costDollars: { total: 0.007 } }),
      'google.serper.dev': () => Response.json({ organic: [], credits: 1 }),
    });
    const cost = async (body: JsonRecord) => (await search(body, { fetchFn })).outcome.attempts[0]!.cost;
    expect(await cost({ providers: ['tavily'], depth: 'thorough' })).toEqual({ amount: 2, unit: 'credits' });
    expect(await cost({ providers: ['exa'] })).toEqual({ amount: 0.007, unit: 'usd' });
    expect(await cost({ providers: ['serper'] })).toEqual({ amount: 1, unit: 'credits' });
    expect(await cost({ providers: ['brave'] })).toEqual({ amount: 1, unit: 'requests' });
  });

  it('refuses a malformed request without repeating the query', () => {
    for (const bad of [{ query: '' }, { query: 'x'.repeat(401) }, { providers: [] }, { providers: ['google'] }, { providers: ['exa', 'exa'] },
      { maxResults: 11 }, { depth: 'deep' }, { includeDomains: ['https://a.example/'] }, { providerKeys: 'installation' }, { max_results: 3 }, { apiKey: 'k' }]) {
      let message = '';
      try { parseSearchRequest({ query: QUERY, ...bad }, SEARCH_PROVIDERS); } catch (error) { message = (error as Error).message; }
      expect(message, JSON.stringify(bad)).not.toBe('');
      expect(message).not.toContain('Asha');
    }
  });
});
