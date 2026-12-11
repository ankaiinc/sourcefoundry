-- Tenant provider connections: a tenant's own provider key (Tavily, YouTube, ...), encrypted at rest with
-- AES-256-GCM under SOURCEFOUNDRY_CREDENTIALS_KEY and bound to its tenant and provider. Plain keys never persist.

CREATE TABLE IF NOT EXISTS public.sourcefoundry_provider_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.sourcefoundry_tenants(id) ON DELETE CASCADE,
  provider text NOT NULL,
  ciphertext text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  key_last4 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS sourcefoundry_provider_connections_active_idx
  ON public.sourcefoundry_provider_connections (tenant_id, provider)
  WHERE revoked_at IS NULL;

ALTER TABLE public.sourcefoundry_provider_connections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sourcefoundry_provider_connections FROM PUBLIC;
