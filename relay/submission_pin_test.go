package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// postern#1035 (pn1203d review follow-ups): pins that held green under mutation.

// The Worker reads the JSON field "idempotencyKey" (inbound/src/sendrecord.ts). The keyed-worker
// stand-in decodes into the relay's own SendPayload, so a renamed tag would round-trip and stay
// green. Decode the request body as a plain map and pin the wire name itself.
func TestSubmitClient_SendPutsTheKeyOnTheWireAsIdempotencyKey(t *testing.T) {
	var raw map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(b, &raw); err != nil {
			t.Errorf("body not JSON: %v", err)
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	c := newSubmitClientFor("", srv.URL)
	if err := c.Send(SendPayload{From: "a@skyphusion.org", To: []string{"b@example.com"}, Subject: "s", Text: "t", IdempotencyKey: "k-123"}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	if got, ok := raw["idempotencyKey"]; !ok || got != "k-123" {
		t.Fatalf("wire body = %v, want idempotencyKey=k-123", raw)
	}
	for k := range raw {
		if strings.EqualFold(k, "idempotency_key") || k == "IdempotencyKey" {
			t.Errorf("unexpected alternate key name %q on the wire", k)
		}
	}
}

// workerReason puts Worker text into an SMTP reply: printable ASCII only, capped at 160, with a
// send id removed (#993 M4).
func TestWorkerReason_StripsControlAndNonASCIIRunes(t *testing.T) {
	body, _ := json.Marshal(map[string]string{"message": "bad\r\nRCPT TO:<x@y>\x00\x1b[31m café  done\x7f"})
	got := workerReason(string(body))
	for _, r := range got {
		if r < 0x20 || r >= 0x7f {
			t.Fatalf("reply %q carries a non-printable or non-ASCII rune %U", got, r)
		}
	}
	if want := "badRCPT TO:<x@y>[31m caf done"; got != want {
		t.Errorf("reply = %q, want %q", got, want)
	}
}

func TestWorkerReason_IsCappedAt160Characters(t *testing.T) {
	body, _ := json.Marshal(map[string]string{"message": strings.Repeat("a", 500)})
	got := workerReason(string(body))
	if len(got) != 160 {
		t.Fatalf("len(reply) = %d, want exactly 160", len(got))
	}
	// Under the cap nothing is cut.
	short, _ := json.Marshal(map[string]string{"message": strings.Repeat("b", 159)})
	if got := workerReason(string(short)); len(got) != 159 {
		t.Errorf("len(short reply) = %d, want 159", len(got))
	}
}
