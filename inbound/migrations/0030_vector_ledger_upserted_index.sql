-- #963 (a): mode=semantic looks for ledger rows upserted after the index's processing point
-- (WHERE upserted_ms > ?) on every search. Without an index that is a scan of the whole ledger
-- (one row per chunk vector) per query; with it, the read touches only the recent rows.
--
-- ADDITIVE ONLY (CREATE INDEX IF NOT EXISTS), so the #112 deploy gate applies it with no
-- marker. schema.sql carries the same index for a fresh DB.

CREATE INDEX IF NOT EXISTS idx_vector_ledger_upserted ON vector_ledger(upserted_ms);
