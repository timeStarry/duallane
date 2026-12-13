package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/timestarry/duallane/apps/backend/internal/v1"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/auth"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/gate"
)

type expectedUserStore struct {
	auth.Store
	revocations int
}

func (s *expectedUserStore) LookupSessionActor(_ context.Context, tokenHash string, _ time.Time) (*auth.Actor, error) {
	if tokenHash != auth.HashSecret("current-browser-cookie") {
		return nil, nil
	}
	return &auth.Actor{ID: "member-new", Kind: "human", Role: "member"}, nil
}

func (s *expectedUserStore) RevokeSession(context.Context, string, time.Time) (bool, error) {
	s.revocations++
	return true, nil
}

func TestExpectedUserPrecondition(t *testing.T) {
	const header = "X-DualLane-Expected-User"
	for _, tc := range []struct {
		name       string
		expected   []string
		omitCookie bool
		allow      bool
	}{
		{name: "legacy client", allow: true},
		{name: "confirmed", expected: []string{"member-new"}, allow: true},
		{name: "changed", expected: []string{"member-old"}},
		{name: "malformed", expected: []string{"member%ZZ"}},
		{name: "empty", expected: []string{""}},
		{name: "ambiguous", expected: []string{"member-new", "member-old"}},
		{name: "no credential", expected: []string{"member-new"}, omitCookie: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &expectedUserStore{}
			handler := auth.NewHTTPHandler(auth.HTTPHandler{
				Service:          auth.NewService(auth.ServiceOptions{Store: store}),
				Environment:      auth.ProductionEnvironment,
				WorkspaceEnabled: func() bool { return true },
			})
			messages := &fakeMessageService{}
			router := NewRouter(RouterOptions{
				Gate: gate.New("true"), AuthRoutes: handler, ActorResolver: handler,
				Messages: messages, V1: v1.NewHTTPHandler(nil, handler),
			})
			call := func(method, path, body string, accepted int) *httptest.ResponseRecorder {
				t.Helper()
				req := httptest.NewRequest(method, path, strings.NewReader(body))
				if !tc.omitCookie {
					req.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "current-browser-cookie"})
				}
				for _, value := range tc.expected {
					req.Header.Add(header, value)
				}
				res := httptest.NewRecorder()
				router.ServeHTTP(res, req)
				if tc.allow {
					if res.Code != accepted {
						t.Fatalf("%s status %d, want %d", path, res.Code, accepted)
					}
				} else if res.Code != http.StatusUnauthorized || !strings.Contains(res.Body.String(), "auth.required") ||
					strings.Contains(res.Body.String(), "member-") || strings.Contains(res.Body.String(), "current-browser-cookie") {
					t.Fatalf("%s did not return a content-free auth.required error, status %d", path, res.Code)
				}
				return res
			}
			call(http.MethodPost, "/api/workspace/messages", `{"conversationId":"group","clientMessageId":"local"}`, http.StatusCreated)
			if (tc.allow && messages.createInput.ActorID != "member-new") || (!tc.allow && messages.createInput.ActorID != "") {
				t.Fatal("unexpected delivery to the message service")
			}
			// Invalid JSON reaches v1 decoding only after the actor was accepted.
			call(http.MethodPatch, "/api/v1/messages/example", "{", http.StatusBadRequest)
			if tc.omitCookie {
				return
			}
			res := call(http.MethodPost, "/api/auth/logout", "", http.StatusOK)
			if tc.allow {
				if store.revocations != 1 || len(res.Result().Cookies()) != 1 {
					t.Fatal("confirmed logout should revoke and clear the browser session")
				}
			} else if store.revocations != 0 || len(res.Result().Cookies()) != 0 {
				t.Fatal("stale logout changed another account's session")
			}
		})
	}
}
