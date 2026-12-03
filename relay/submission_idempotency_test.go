package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
)

// #993: the submission door derives an idempotency key per accepted DATA transaction, and a
// resend of the same DATA is the recorded outcome, never a second dispatch. The worker stand-in
// here models the real record store (inbound/src/sendrecord.ts): one record per
// (send token + From, key), a fingerprint check, and the states accepted / pending / unknown.

const sharedFrom = "shared@skyphusion.org"

type sendRecord struct {
	state       string // accepted | unknown | pending
	fingerprint string
}

// keyedWorker is the worker as the door sees it. `next` is consumed by the next NEW keyed send:
//
//	""          dispatch, record accepted, answer 200
//	"lost"      dispatch, record accepted, then the connection dies before the answer reaches the door
//	"5xx"       dispatch attempted, outcome unknown, answer 503
//	"pre"       answer 503 before anything is claimed (nothing dispatched, no record)
type keyedWorker struct {
	mu         sync.Mutex
	users      map[string]string // login -> bound From
	records    map[string]*sendRecord
	dispatched int
	keys       []string
	next       string
}

func newKeyedWorker(users map[string]string) *keyedWorker {
	return &keyedWorker{users: users, records: map[string]*sendRecord{}}
}

func (w *keyedWorker) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/smtp-auth", func(rw http.ResponseWriter, r *http.Request) {
		var body struct{ Username, Secret string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		from, ok := w.users[body.Username]
		if !ok || body.Secret != loopbackPass {
			_ = json.NewEncoder(rw).Encode(map[string]any{"ok": false})
			return
		}
		_ = json.NewEncoder(rw).Encode(map[string]any{"ok": true, "from": from})
	})
	mux.HandleFunc("/api/send", func(rw http.ResponseWriter, r *http.Request) {
		var p SendPayload
		_ = json.NewDecoder(r.Body).Decode(&p)
		w.mu.Lock()
		defer w.mu.Unlock()
		reply := func(status int, v map[string]any) {
			rw.WriteHeader(status)
			_ = json.NewEncoder(rw).Encode(v)
		}
		if p.IdempotencyKey == "" {
			w.dispatched++
			reply(200, map[string]any{"ok": true})
			return
		}
		w.keys = append(w.keys, p.IdempotencyKey)
		// Same shape check as the worker's KEY_RE.
		if !regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`).MatchString(p.IdempotencyKey) {
			reply(400, map[string]any{"ok": false, "error": "E_VALIDATION_ERROR"})
			return
		}
		fp := fmt.Sprintf("%v|%v|%v|%s|%s", p.To, p.CC, p.BCC, p.Subject, p.Text)
		id := p.From + "|" + p.IdempotencyKey // owner is the send token + From
		if rec, ok := w.records[id]; ok {
			switch {
			case rec.fingerprint != fp:
				reply(409, map[string]any{"ok": false, "error": "E_IDEMPOTENCY_MISMATCH", "message": "different request", "sendId": "snd_x"})
			case rec.state == "accepted":
				reply(200, map[string]any{"ok": true, "replayed": true, "state": "accepted"})
			case rec.state == "pending":
				reply(409, map[string]any{"ok": false, "error": "E_SEND_IN_PROGRESS", "message": "in progress", "sendId": "snd_x"})
			default:
				reply(409, map[string]any{"ok": false, "error": "E_SEND_OUTCOME_UNKNOWN", "message": "unknown", "sendId": "snd_x"})
			}
			return
		}
		mode := w.next
		w.next = ""
		if mode == "pre" {
			reply(503, map[string]any{"ok": false, "error": "E_INTERNAL_SERVER_ERROR"})
			return
		}
		w.dispatched++
		switch mode {
		case "5xx":
			w.records[id] = &sendRecord{state: "unknown", fingerprint: fp}
			reply(503, map[string]any{"ok": false, "error": "E_INTERNAL_SERVER_ERROR"})
		case "lost":
			w.records[id] = &sendRecord{state: "accepted", fingerprint: fp}
			conn, _, err := rw.(http.Hijacker).Hijack()
			if err == nil {
				_ = conn.Close()
			}
		default:
			w.records[id] = &sendRecord{state: "accepted", fingerprint: fp}
			reply(200, map[string]any{"ok": true})
		}
	})
	return mux
}

func (w *keyedWorker) counts() (dispatched, records int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.dispatched, len(w.records)
}

// submit runs one whole SMTP transaction as `login` and returns the SMTP error (nil on 250).
func submit(t *testing.T, addr, login, rcpt, data string) error {
	t.Helper()
	c := dialSTARTTLS(t, addr)
	defer c.Close()
	if err := c.Auth(loginAuth{login, loopbackPass}); err != nil {
		t.Fatalf("AUTH %s: %v", login, err)
	}
	if err := c.Mail("whoever@example.com"); err != nil {
		t.Fatalf("MAIL: %v", err)
	}
	if err := c.Rcpt(rcpt); err != nil {
		t.Fatalf("RCPT: %v", err)
	}
	wc, err := c.Data()
	if err != nil {
		t.Fatalf("DATA: %v", err)
	}
	if _, err := wc.Write([]byte(data)); err != nil {
		t.Fatalf("write: %v", err)
	}
	return wc.Close()
}

func msg(from, to, msgID, body string) string {
	h := "From: " + from + "\r\nTo: " + to + "\r\nSubject: s\r\n"
	if msgID != "" {
		h += "Message-ID: " + msgID + "\r\n"
	}
	return h + "\r\n" + body + "\r\n"
}

func boot(t *testing.T, w *keyedWorker) string {
	ws := httptest.NewServer(w.handler())
	t.Cleanup(ws.Close)
	return bootLoopbackSubmission(t, ws)
}

func TestDoorKey_ResendAfterAnUnanswered5xxIsOneDispatchOneRecord(t *testing.T) {
	for _, mode := range []string{"pre", "lost"} {
		t.Run(mode, func(t *testing.T) {
			w := newKeyedWorker(map[string]string{"alice": sharedFrom})
			addr := boot(t, w)
			data := msg(sharedFrom, "bob@example.com", "<m1@x>", "hello")
			w.next = mode
			if err := submit(t, addr, "alice", "bob@example.com", data); smtpErrCode(err) < 400 || smtpErrCode(err) >= 500 {
				t.Fatalf("first attempt must be a transient 4xx, got %v", err)
			}
			if err := submit(t, addr, "alice", "bob@example.com", data); err != nil {
				t.Fatalf("the resend must be 250, got %v", err)
			}
			if d, r := w.counts(); d != 1 || r != 1 {
				t.Fatalf("dispatches=%d records=%d, want 1 and 1", d, r)
			}
		})
	}
}

func TestDoorKey_AWorker5xxThatLeavesTheOutcomeUnknownIsNotResent(t *testing.T) {
	w := newKeyedWorker(map[string]string{"alice": sharedFrom})
	addr := boot(t, w)
	data := msg(sharedFrom, "bob@example.com", "<m1@x>", "hello")
	w.next = "5xx"
	if c := smtpErrCode(submit(t, addr, "alice", "bob@example.com", data)); c != 451 {
		t.Fatalf("first attempt = %d, want 451", c)
	}
	err := submit(t, addr, "alice", "bob@example.com", data)
	if c := smtpErrCode(err); c != 554 {
		t.Fatalf("resend = %v, want a permanent 554 (the mail may have been sent)", err)
	}
	if !strings.Contains(err.Error(), "may have been sent") || strings.Contains(err.Error(), "snd_") {
		t.Fatalf("reply text must say the mail may have been sent and carry no send id: %v", err)
	}
	if d, r := w.counts(); d != 1 || r != 1 {
		t.Fatalf("dispatches=%d records=%d, want 1 and 1", d, r)
	}
}

func TestDoorKey_TwoLoginsBoundToOneFromWithTheSameMessageIDSendTwice(t *testing.T) {
	// from_addr is not unique: at the worker both logins share one owner, so the door key is the
	// only thing between them.
	w := newKeyedWorker(map[string]string{"alice": sharedFrom, "bob": sharedFrom})
	addr := boot(t, w)
	data := msg(sharedFrom, "carol@example.com", "<same@x>", "hello")
	for _, login := range []string{"alice", "bob"} {
		if err := submit(t, addr, login, "carol@example.com", data); err != nil {
			t.Fatalf("%s: %v", login, err)
		}
	}
	if d, r := w.counts(); d != 2 || r != 2 {
		t.Fatalf("dispatches=%d records=%d, want 2 and 2", d, r)
	}
	if w.keys[0] == w.keys[1] {
		t.Fatal("two logins derived the same key")
	}
}

func TestDoorKey_TwoLoginsOnDifferentFromsSendTwice(t *testing.T) {
	w := newKeyedWorker(map[string]string{"alice": sharedFrom, "carol": "carol@skyphusion.org"})
	addr := boot(t, w)
	if err := submit(t, addr, "alice", "d@example.com", msg(sharedFrom, "d@example.com", "<same@x>", "hi")); err != nil {
		t.Fatal(err)
	}
	if err := submit(t, addr, "carol", "d@example.com", msg("carol@skyphusion.org", "d@example.com", "<same@x>", "hi")); err != nil {
		t.Fatal(err)
	}
	if d, r := w.counts(); d != 2 || r != 2 {
		t.Fatalf("dispatches=%d records=%d, want 2 and 2", d, r)
	}
}

func TestDoorKey_AnEditedResendUnderTheSameMessageIDIsANewSendNotAConflict(t *testing.T) {
	w := newKeyedWorker(map[string]string{"alice": sharedFrom})
	addr := boot(t, w)
	for _, body := range []string{"first draft", "second draft"} {
		if err := submit(t, addr, "alice", "bob@example.com", msg(sharedFrom, "bob@example.com", "<m@x>", body)); err != nil {
			t.Fatalf("%q: %v", body, err)
		}
	}
	if d, r := w.counts(); d != 2 || r != 2 {
		t.Fatalf("dispatches=%d records=%d, want 2 and 2", d, r)
	}
}

func TestDoorKey_NoMessageIDTwoBodiesAreTwoSends(t *testing.T) {
	w := newKeyedWorker(map[string]string{"alice": sharedFrom})
	addr := boot(t, w)
	for _, body := range []string{"one", "two"} {
		if err := submit(t, addr, "alice", "bob@example.com", msg(sharedFrom, "bob@example.com", "", body)); err != nil {
			t.Fatal(err)
		}
	}
	if d, r := w.counts(); d != 2 || r != 2 {
		t.Fatalf("dispatches=%d records=%d, want 2 and 2", d, r)
	}
}

func TestDoorKey_ARetryOnANewConnectionDerivesTheSameKey(t *testing.T) {
	// A restart or a second door replica between the two attempts: nothing per-process in the key.
	w := newKeyedWorker(map[string]string{"alice": sharedFrom})
	data := msg(sharedFrom, "bob@example.com", "<m@x>", "hello")
	if err := submit(t, boot(t, w), "alice", "bob@example.com", data); err != nil {
		t.Fatal(err)
	}
	if err := submit(t, boot(t, w), "alice", "bob@example.com", data); err != nil {
		t.Fatal(err)
	}
	if len(w.keys) != 2 || w.keys[0] != w.keys[1] {
		t.Fatalf("keys differ across two doors: %v", w.keys)
	}
	if d, r := w.counts(); d != 1 || r != 1 {
		t.Fatalf("dispatches=%d records=%d, want 1 and 1", d, r)
	}
}

func TestSubmissionKey_ShapeAndFraming(t *testing.T) {
	k := submissionKey("alice", sharedFrom, []string{"a@x", "b@x"}, "<m@x>", []byte("d"))
	if !regexp.MustCompile(`^smtp1:[0-9a-f]{64}$`).MatchString(k) {
		t.Fatalf("shape: %q", k)
	}
	if strings.Contains(k, "m@x") || strings.Contains(k, "alice") {
		t.Fatalf("the key must not carry its inputs: %q", k)
	}
	same := submissionKey("alice", sharedFrom, []string{"a@x", "b@x"}, "<m@x>", []byte("d"))
	if k != same {
		t.Fatal("not deterministic")
	}
	// Each of these differs from k in exactly one input, or moves a boundary between fields.
	for name, other := range map[string]string{
		"login":        submissionKey("alicf", sharedFrom, []string{"a@x", "b@x"}, "<m@x>", []byte("d")),
		"from":         submissionKey("alice", "other@skyphusion.org", []string{"a@x", "b@x"}, "<m@x>", []byte("d")),
		"recipients":   submissionKey("alice", sharedFrom, []string{"a@x"}, "<m@x>", []byte("d")),
		"order":        submissionKey("alice", sharedFrom, []string{"b@x", "a@x"}, "<m@x>", []byte("d")),
		"message-id":   submissionKey("alice", sharedFrom, []string{"a@x", "b@x"}, "<n@x>", []byte("d")),
		"data":         submissionKey("alice", sharedFrom, []string{"a@x", "b@x"}, "<m@x>", []byte("e")),
		"boundary":     submissionKey("alic", "e"+sharedFrom, []string{"a@x", "b@x"}, "<m@x>", []byte("d")),
		"rcpt-framing": submissionKey("alice", sharedFrom, []string{"a@xb@x"}, "<m@x>", []byte("d")),
	} {
		if other == k {
			t.Errorf("changing the %s did not change the key", name)
		}
	}
	// An input of any size or charset still yields the fixed shape.
	long := strings.Repeat("<\x00>@", 400)
	if !regexp.MustCompile(`^smtp1:[0-9a-f]{64}$`).MatchString(submissionKey(long, long, []string{long}, long, []byte(long))) {
		t.Fatal("hostile input broke the shape")
	}
}

func TestMapSendError_KeyedConflicts(t *testing.T) {
	body := func(code string) *sendError {
		return &sendError{status: 409, msg: `{"ok":false,"error":"` + code + `","message":"read its record","sendId":"snd_0123456789abcdef0123456789abcdef"}`}
	}
	for code, want := range map[string]int{
		"E_SEND_IN_PROGRESS":     451,
		"E_SEND_OUTCOME_UNKNOWN": 554,
		"E_IDEMPOTENCY_MISMATCH": 554,
		"E_SOMETHING_NEW":        554,
	} {
		err := mapSendError(SendPayload{From: sharedFrom}, body(code))
		if got := smtpCode(err); got != want {
			t.Errorf("%s -> %d, want %d", code, got, want)
		}
		if strings.Contains(err.Error(), "snd_") || strings.Contains(err.Error(), "read its record") {
			t.Errorf("%s: the worker body was echoed into the reply: %v", code, err)
		}
	}
	if smtpCode(mapSendError(SendPayload{}, &sendError{status: 409, msg: "not json"})) != 554 {
		t.Error("an unparseable 409 must still be a fixed permanent reply")
	}
}

func TestMapSendError_NoWorkerBodyReachesTheReply(t *testing.T) {
	const id = "snd_0123456789abcdef0123456789abcdef"
	for _, status := range []int{400, 404, 422} {
		body := `{"ok":false,"error":"E_VALIDATION_ERROR","message":"to is required ` + id + `","sendId":"` + id + `","extra":{"x":1}}`
		err := mapSendError(SendPayload{From: sharedFrom}, &sendError{status: status, msg: body})
		if smtpCode(err) != 550 {
			t.Errorf("%d -> %d, want 550", status, smtpCode(err))
		}
		if strings.Contains(err.Error(), "snd_") || strings.Contains(err.Error(), "{") || strings.Contains(err.Error(), "sendId") {
			t.Errorf("%d: the raw Worker body reached the reply: %v", status, err)
		}
		if !strings.Contains(err.Error(), "to is required") {
			t.Errorf("%d: the Worker's message field should still reach the client: %v", status, err)
		}
	}
	// A body that is not JSON, or has no message, never echoes either.
	for _, raw := range []string{"<html>blocked</html>", `{"sendId":"` + id + `"}`, ""} {
		err := mapSendError(SendPayload{}, &sendError{status: 400, msg: raw})
		if strings.Contains(err.Error(), "html") || strings.Contains(err.Error(), "snd_") {
			t.Errorf("echoed %q: %v", raw, err)
		}
	}
}

func TestMapSendError_RateLimitIsTransient(t *testing.T) {
	err := mapSendError(SendPayload{From: sharedFrom}, &sendError{status: 429, msg: `{"ok":false,"error":"E_RATE_LIMIT_EXCEEDED","sendId":"snd_0123456789abcdef0123456789abcdef"}`})
	if smtpCode(err) != 451 {
		t.Fatalf("429 -> %d, want 451", smtpCode(err))
	}
	if strings.Contains(err.Error(), "snd_") {
		t.Fatalf("send id echoed: %v", err)
	}
}

func TestDoorKey_TheLoginIsCanonicalisedSoACaseChangeIsStillAResend(t *testing.T) {
	w := newKeyedWorker(map[string]string{"alice": sharedFrom, "Alice": sharedFrom})
	addr := boot(t, w)
	data := msg(sharedFrom, "bob@example.com", "<m@x>", "hello")
	if err := submit(t, addr, "Alice", "bob@example.com", data); err != nil {
		t.Fatal(err)
	}
	if err := submit(t, addr, "alice", "bob@example.com", data); err != nil {
		t.Fatal(err)
	}
	if d, r := w.counts(); d != 1 || r != 1 {
		t.Fatalf("dispatches=%d records=%d, want 1 and 1 (Alice and alice are one login)", d, r)
	}
}
