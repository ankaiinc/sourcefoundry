/**
 * Tenant provider keys ("hosted model 2" in docs/provider-keys.md): a tenant stores its own provider key, encrypted
 * at rest and bound to that tenant and provider. The worker decrypts it only to run that tenant's sources.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Every provider a tenant may connect, and the key name its adapter reads. */
export const PROVIDER_KEY_NAMES = {
  tavily: 'TAVILY_API_KEY',
  exa: 'EXA_API_KEY',
  serper: 'SERPER_API_KEY',
  brave: 'BRAVE_SEARCH_API_KEY',
  youtube: 'YOUTUBE_API_KEY',
  github: 'GITHUB_TOKEN',
  x: 'X_API_BEARER_TOKEN',
  apify: 'APIFY_API_TOKEN',
  firecrawl: 'FIRECRAWL_API_KEY',
} as const;
export type ConnectableProvider = keyof typeof PROVIDER_KEY_NAMES;

export function connectableProvider(value: string): ConnectableProvider | null {
  return Object.hasOwn(PROVIDER_KEY_NAMES, value) ? value as ConnectableProvider : null;
}

/** The capability /v1/meta advertises when this installation can hold tenant keys. */
export const TENANT_PROVIDER_KEYS_CAPABILITY = 'provider-connections:tenant';

export interface EncryptedKey { ciphertext: string; iv: string; authTag: string; keyLast4: string }

/** The 32-byte master key from SOURCEFOUNDRY_CREDENTIALS_KEY (base64 or hex), or null when not configured. */
export function credentialsKey(value: string | undefined): Buffer | null {
  const raw = value?.trim();
  if (!raw) return null;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('SOURCEFOUNDRY_CREDENTIALS_KEY must be 32 bytes, as 64 hex characters or base64');
  return key;
}

const aad = (tenantId: string, provider: string) => Buffer.from(`sourcefoundry:provider-connection:${tenantId}:${provider}`);

export function encryptProviderKey(master: Buffer, tenantId: string, provider: ConnectableProvider, apiKey: string): EncryptedKey {
  const key = apiKey.trim();
  if (key.length < 8 || key.length > 512 || /\s/.test(key)) throw new Error('apiKey must be 8-512 characters without spaces');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', master, iv);
  cipher.setAAD(aad(tenantId, provider));
  const ciphertext = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64'), keyLast4: key.slice(-4) };
}

/** Decrypts a stored key; fails if it was moved to another tenant or provider, or the master key changed. */
export function decryptProviderKey(master: Buffer, tenantId: string, provider: string, stored: Omit<EncryptedKey, 'keyLast4'>): string {
  const decipher = createDecipheriv('aes-256-gcm', master, Buffer.from(stored.iv, 'base64'));
  decipher.setAAD(aad(tenantId, provider));
  decipher.setAuthTag(Buffer.from(stored.authTag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(stored.ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

export interface ProviderConnection { provider: ConnectableProvider; keyLast4: string; createdAt: string; updatedAt: string }
export interface StoredProviderConnection extends ProviderConnection { ciphertext: string; iv: string; authTag: string }

/**
 * The key environment for one source run. A tenant's own keys always win. A source marked providerKeys: "tenant"
 * gets only its tenant's keys, so a missing key fails visibly instead of spending the installation's account.
 */
export function providerEnvFor(input: {
  tenantId: string;
  tenantOnly: boolean;
  connections: readonly StoredProviderConnection[];
  master: Buffer | null;
  installation: Record<string, string | undefined>;
}): Record<string, string | undefined> {
  const own: Record<string, string> = {};
  if (input.connections.length && !input.master) {
    throw new Error('this tenant has provider connections but SOURCEFOUNDRY_CREDENTIALS_KEY is not configured');
  }
  for (const c of input.connections) {
    own[PROVIDER_KEY_NAMES[c.provider]] = decryptProviderKey(input.master!, input.tenantId, c.provider, c);
  }
  return input.tenantOnly ? own : { ...input.installation, ...own };
}
