-- Durable send record (#986, epic #980 section 2).
--
-- One row per send/reply/draft-send, written as `pending` BEFORE the provider is called, so
-- a caller can recover the outcome of a send whose response it never saw, and a retry with
-- the same idempotency key reconciles to ONE row instead of a second send.
--
-- Privacy: the row holds NO address, subject, body or raw error text. Only ids, a hash of
-- the idempotency key, a sha256 fingerprint of the request, a recipient COUNT, the state and
-- a fixed E_* code. It is its own table: the FTS triggers are on `messages` only, and this is
-- never indexed. Rows older than 14 days are pruned on the next claim (CONTRACT).
--
--   cred       sha256 of the credential that made the send. READ access is keyed on this.
--   owner      sha256(cred | resolved From). The idempotency key is unique per owner, which
--              is what separates SMTP users behind the one door token.
--   key_hash   sha256(owner | key), or NULL for a keyless send. The raw key is never stored.
--   state      pending | accepted | failed | unknown
--   stored     1 once the Sent copy is saved; 0 when the provider accepted but the save failed.
--
-- ADDITIVE ONLY (CREATE TABLE / INDEX), so the #112 deploy gate applies it with no marker.
-- schema.sql carries the same table for a fresh DB.

CREATE TABLE IF NOT EXISTS send_records (
  id                  TEXT PRIMARY KEY,
  cred                TEXT NOT NULL,
  owner               TEXT NOT NULL,
  key_hash            TEXT,
  fingerprint         TEXT NOT NULL,
  message_id          TEXT NOT NULL,
  state               TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'failed', 'unknown')),
  attempts            INTEGER NOT NULL DEFAULT 1,
  provider_message_id TEXT,
  thread_id           TEXT,
  stored              INTEGER NOT NULL DEFAULT 0,
  error_code          TEXT,
  recipient_count     INTEGER NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_send_records_key ON send_records(owner, key_hash) WHERE key_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_send_records_created ON send_records(created_at);
