-- The service principal for the IMAP DOOR token slot (#1008, POSTERN_API_TOKEN_DOOR).
--
-- That slot resolves to the `door` scope and nothing else: it can ask the Worker to mint a
-- door credential for a verified password. Its audit rows name this principal, so a door
-- login is told apart from the operator (svc_both) and the admin slot (svc_admin). Seeded
-- the same way migrations 0019 and 0021 seed the other slots.
--
-- ADDITIVE ONLY (INSERT ... VALUES seed), so the #112 deploy gate applies it with no
-- marker. schema.sql carries the same seed for a fresh DB.

INSERT OR IGNORE INTO principals (id, kind, display_name, label, created_by, created_at) VALUES ('svc_door', 'service', 'POSTERN_API_TOKEN_DOOR', 'static slot', 'migration', '2026-11-11T00:00:00.000Z');
