-- imported_by: the address an imported row is a private copy for (IMAP APPEND and
-- POST /api/imap/import). NULL on every row that was delivered or sent through Postern.
-- An imported row is read by its importer only; it never merges into a row it did not
-- create, a real delivery never merges into it, and a whole-store thread lookup skips it.
--
-- ADDITIVE ONLY (ALTER ADD COLUMN, CREATE INDEX), so the deploy gate applies it with no
-- marker. schema.sql carries the same column and index for a fresh DB.
ALTER TABLE messages ADD COLUMN imported_by TEXT;
CREATE INDEX IF NOT EXISTS idx_imported_by ON messages(imported_by) WHERE imported_by IS NOT NULL;
