-- 031_request_payload_hash (BE-7 QA): the hash of the canonical payload of a request (plan id, the sorted GTINs,
-- collectImages), stored with its idempotency key. The same key with the same payload replays the request; the same
-- key with another payload is refused (409 IDEMPOTENCY_KEY_REUSED). Expand only: nullable, ignored by older versions.
ALTER TABLE {{app}}.enrichment_request ADD COLUMN IF NOT EXISTS payload_hash TEXT;
