-- Daily count of instant-search provider calls, for spend limits. It holds no query, result or caller detail.

CREATE TABLE IF NOT EXISTS public.sourcefoundry_search_usage (
  tenant_id uuid NOT NULL REFERENCES public.sourcefoundry_tenants(id) ON DELETE CASCADE,
  provider text NOT NULL,
  provider_keys text NOT NULL CHECK (provider_keys IN ('tenant', 'installation')),
  day date NOT NULL,
  calls integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider, provider_keys, tenant_id)
);

ALTER TABLE public.sourcefoundry_search_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sourcefoundry_search_usage FROM PUBLIC;
