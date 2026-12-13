package realtime

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/auth"
	workspaceEvents "github.com/timestarry/duallane/apps/backend/internal/workspace/events"
)

func TestHelloExpectedUserGuardsReplay(t *testing.T) {
	for _, tc := range []struct {
		name, hello, wantCode string
	}{
		{"legacy", `{"type":"hello","version":1,"lastSeq":0}`, ""},
		{"confirmed", `{"type":"hello","expectedUserId":"member-new"}`, ""},
		{"changed", `{"type":"hello","expectedUserId":"member-old"}`, auth.CodeRequired},
		{"empty", `{"type":"hello","expectedUserId":""}`, "realtime.invalid"},
		{"null", `{"type":"hello","expectedUserId":null}`, "realtime.invalid"},
		{"wrong type", `{"type":"hello","expectedUserId":42}`, "realtime.invalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			events := &fakeEventService{results: map[int64]workspaceEvents.ReplayResult{
				0: {CurrentSeq: 1, ReplayCount: 1, Events: []workspaceEvents.Event{event(1)}},
			}}
			presence := &fakePresence{}
			server := httptest.NewServer(NewHandler(HandlerOptions{
				ActorResolver: &fakeResolver{actor: &auth.Actor{ID: "member-new", Kind: "human", Role: "member"}},
				Events:        events, Presence: presence,
				PollInterval: time.Hour, HeartbeatInterval: time.Hour,
			}))
			defer server.Close()
			connection := dial(t, server.URL, nil)
			defer connection.CloseNow()
			writeText(t, connection, tc.hello)
			frame := readFrame(t, connection)
			if tc.wantCode == "" {
				if frame["type"] != "ready" || readFrame(t, connection)["type"] != "event" {
					t.Fatal("confirmed member did not receive replay")
				}
				return
			}
			body, err := json.Marshal(frame)
			if err != nil || frame["type"] != "error" || frame["error"].(map[string]any)["code"] != tc.wantCode ||
				strings.Contains(string(body), "member-") {
				t.Fatal("expected a content-free rejection before replay")
			}
			if tc.wantCode == auth.CodeRequired {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_, _, err = connection.Read(ctx)
				if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
					t.Fatal("stale connection must close before any event is sent")
				}
			}
			events.mu.Lock()
			defer events.mu.Unlock()
			if registrations, _, _ := presence.counts(); len(events.calls) != 0 || registrations != 0 {
				t.Fatal("rejected hello reached replay or presence registration")
			}
		})
	}
}
