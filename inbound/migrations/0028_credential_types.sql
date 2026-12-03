-- Human bearer credentials (#1008): `credentials.type` gains two values, `human_token` (a
-- personal API token, prefix pst_) and `door` (an IMAP door credential, prefix psd_). The
-- table already carries everything they need (lookup = sha256 of the presented value,
-- caps, label, expires_at, last_used_at, revoked_at), so no column changes.
--
-- This index serves the per-principal queries on live credentials: the live-count cap on
-- tokens and door credentials, and revoke-all. ADDITIVE ONLY (CREATE INDEX IF NOT EXISTS),
-- so the deploy gate applies it with no marker. schema.sql carries the same index.
CREATE INDEX IF NOT EXISTS idx_credentials_type_principal ON credentials(principal_id, type) WHERE revoked_at IS NULL;
