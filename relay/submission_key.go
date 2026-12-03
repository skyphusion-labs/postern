package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"hash"
)

// submissionKeyVersion tags the derivation. Change the inputs, change the tag: an old key can
// then never be mistaken for a new one.
const submissionKeyVersion = "smtp1"

// submissionKey derives the Worker idempotency key for ONE accepted DATA transaction (#993).
//
// A client whose submission got no answer (a Worker 5xx, a timeout, a dropped connection) sends
// the same message again; the Worker then reconciles to the one send record instead of
// dispatching twice. The key therefore has to be the same for the retry and different for
// anything that is not a retry:
//
//   - the canonical login, so two logins that share one From (from_addr is not unique) can
//     neither collide nor probe each other's outcome through the SMTP reply;
//   - the bound From and the envelope recipients, as received;
//   - the Message-ID header, and a SHA-256 of the exact DATA bytes, so an edited resend is a new
//     send and never a 409 for the life of the record.
//
// No random or per-process input: two door replicas, or a restart between the two attempts,
// derive the same key. Every field is client-chosen, so each is length-framed (no two field
// lists hash alike), and the result is a fixed-shape value the Worker's key check accepts
// (^[A-Za-z0-9._:-]{1,128}$). The raw Message-ID is never sent as the key.
//
// The key is not a secret: its inputs are guessable. Authority stays with the send token and the
// From the Worker scopes the record to.
func submissionKey(login, boundFrom string, rcpts []string, messageID string, data []byte) string {
	h := sha256.New()
	frame(h, submissionKeyVersion)
	frame(h, login)
	frame(h, boundFrom)
	var n [8]byte
	binary.BigEndian.PutUint64(n[:], uint64(len(rcpts)))
	h.Write(n[:])
	for _, r := range rcpts {
		frame(h, r)
	}
	frame(h, messageID)
	sum := sha256.Sum256(data)
	h.Write(sum[:])
	return submissionKeyVersion + ":" + hex.EncodeToString(h.Sum(nil))
}

func frame(h hash.Hash, s string) {
	var n [8]byte
	binary.BigEndian.PutUint64(n[:], uint64(len(s)))
	h.Write(n[:])
	h.Write([]byte(s))
}
