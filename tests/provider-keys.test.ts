import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainOnce } from '../src/pipeline.js';
import { credentialsKey, decryptProviderKey, encryptProviderKey, providerEnvFor } from '../src/provider-keys.js';
import { buildSourceFeed } from '../src/source-feeds.js';
import { MemorySignalRepository } from '../src/testing/memory-repository.js';

const master = randomBytes(32);

describe('tenant provider keys', () => {
  it('encrypts a key so it decrypts only for its own tenant and provider', () => {
    const stored = encryptProviderKey(master, 'tenant-a', 'tavily', 'tvly-own-key-1234');
    expect(stored.keyLast4).toBe('1234');
    expect(JSON.stringify(stored)).not.toContain('tvly-own-key');
    expect(decryptProviderKey(master, 'tenant-a', 'tavily', stored)).toBe('tvly-own-key-1234');
    expect(() => decryptProviderKey(master, 'tenant-b', 'tavily', stored)).toThrow();
    expect(() => decryptProviderKey(master, 'tenant-a', 'exa', stored)).toThrow();
    expect(() => decryptProviderKey(randomBytes(32), 'tenant-a', 'tavily', stored)).toThrow();
  });

  it('accepts a 32-byte master key as hex or base64 and refuses anything else', () => {
    expect(credentialsKey(undefined)).toBeNull();
    expect(credentialsKey(master.toString('hex'))?.equals(master)).toBe(true);
    expect(credentialsKey(master.toString('base64'))?.equals(master)).toBe(true);
    expect(() => credentialsKey('short')).toThrow('32 bytes');
  });

  it("prefers the tenant's own key, and gives a tenant-only source nothing else", () => {
    const own = { provider: 'tavily' as const, createdAt: '', updatedAt: '', ...encryptProviderKey(master, 't', 'tavily', 'tenant-tavily-key') };
    const installation = { TAVILY_API_KEY: 'installation-key', EXA_API_KEY: 'installation-exa' };
    expect(providerEnvFor({ tenantId: 't', tenantOnly: false, connections: [own], master, installation }))
      .toMatchObject({ TAVILY_API_KEY: 'tenant-tavily-key', EXA_API_KEY: 'installation-exa' });
    expect(providerEnvFor({ tenantId: 't', tenantOnly: true, connections: [own], master, installation }))
      .toEqual({ TAVILY_API_KEY: 'tenant-tavily-key' });
    expect(providerEnvFor({ tenantId: 't', tenantOnly: true, connections: [], master, installation })).toEqual({});
    expect(() => providerEnvFor({ tenantId: 't', tenantOnly: false, connections: [own], master: null, installation }))
      .toThrow('SOURCEFOUNDRY_CREDENTIALS_KEY');
  });
});

describe('discovery on tenant keys', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.SOURCEFOUNDRY_CREDENTIALS_KEY = master.toString('hex');
    process.env.TAVILY_API_KEY = 'installation-key';
  });
  afterEach(() => { process.env = { ...saved }; });

  async function tenantOnlyFeed(repo: MemorySignalRepository, provider: 'tavily' | 'youtube') {
    const tenant = await repo.upsertTenant({ slug: `brand-${provider}`, name: 'Brand' });
    await buildSourceFeed(repo, {
      tenantId: tenant.id, idempotencyKey: `k-${provider}`, name: 'Brand feed', purpose: 'Market stories.',
      sources: [{ kind: 'discovery', label: 'Search', provider, providerKeys: 'tenant', queries: ['cloud cost'] }],
      everyMinutes: 720, maxItemsPerRun: 10, maxCandidatesPerRun: 5,
    }, { agentManaged: true, minIntervalMinutes: 720, maxItemsPerFetch: 10, maxSources: 3 });
    const [source] = [...repo.sources.values()];
    return { tenant, source: source! };
  }

  it("runs a tenant-only source on that tenant's key, never the installation's", async () => {
    const repo = new MemorySignalRepository();
    const { tenant, source } = await tenantOnlyFeed(repo, 'tavily');
    expect(source.metadata.provider_keys).toBe('tenant');
    await repo.upsertProviderConnection(tenant.id, 'tavily', encryptProviderKey(master, tenant.id, 'tavily', 'brand-own-tavily'));

    const sent: string[] = [];
    const fetchFn = async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(JSON.parse(String(init?.body)).api_key));
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await repo.enqueueSourceFetch({ tenantId: tenant.id, sourceId: source.id });
    const result = await drainOnce(repo, { maxAttempts: 5, fetchFn: fetchFn as typeof fetch });
    expect(result.detail.failed).toBeUndefined();
    expect(sent).toEqual(['brand-own-tavily']);
  });

  it('fails a tenant-only source visibly when the tenant has no key, without calling the provider', async () => {
    const repo = new MemorySignalRepository();
    const { tenant, source } = await tenantOnlyFeed(repo, 'tavily');
    let calls = 0;
    await repo.enqueueSourceFetch({ tenantId: tenant.id, sourceId: source.id });
    const result = await drainOnce(repo, { maxAttempts: 5, fetchFn: (async () => { calls += 1; return new Response('{}'); }) as typeof fetch });
    expect(result.detail).toMatchObject({ failed: 1 });
    expect(String(result.detail.error)).toContain('This tenant has no tavily key; store one with PUT /v1/provider-connections/tavily');
    expect(calls).toBe(0);
  });

  it("searches YouTube with the tenant's own YouTube key on the official API", async () => {
    const repo = new MemorySignalRepository();
    const { tenant, source } = await tenantOnlyFeed(repo, 'youtube');
    expect(source.url).toBe('https://www.googleapis.com/youtube/v3/search');
    await repo.upsertProviderConnection(tenant.id, 'youtube', encryptProviderKey(master, tenant.id, 'youtube', 'brand-youtube-key'));
    const urls: string[] = [];
    const fetchFn = async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ items: [{ id: { videoId: 'abc123' }, snippet: { title: 'Cloud cost talk', channelTitle: 'Chan', publishedAt: '2026-12-01T00:00:00Z' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await repo.enqueueSourceFetch({ tenantId: tenant.id, sourceId: source.id });
    const result = await drainOnce(repo, { maxAttempts: 5, fetchFn: fetchFn as typeof fetch });
    expect(result.detail.failed).toBeUndefined();
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]!).hostname).toBe('www.googleapis.com');
    expect(repo.items.size).toBe(1);
  });
});
