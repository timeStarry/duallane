//go:build postgres_integration

package v1

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/auth"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/events"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

func TestPGEditKeepsMemberNamedLikeBroadcast(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 3)
	repo := NewPGRepository(pool, "default")
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		VALUES ('m', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1',
			'{"format":"duallane.message+json;v=1","plainText":"@所有人 明天","blocks":[{"type":"mention","userId":"usr_member","label":"所有人"},{"type":"text","text":" 明天"}]}',
			'@所有人 明天', $1)`, now)
	exec(`INSERT INTO attachments (id, space_id, uploader_id, conversation_id, source_message_id, visibility, status, file_name, mime_type, byte_size, created_at)
		VALUES ('a', 'default', 'usr_owner', 'conv_grp_1', 'm', 'conversation', 'available', 'plan.pdf', 'application/pdf', 2048, $1)`, now)
	exec(`INSERT INTO message_attachments (message_id, attachment_id) VALUES ('m', 'a')`)
	assertSaved := func(want string) {
		t.Helper()
		var kept, file, event bool
		if err := conn.QueryRow(ctx, `SELECT
			plain_text=$1 AND content_json::jsonb->>'plainText'=$1 AND coalesce(content_json::jsonb #>> '{blocks,0,userId}', '') = 'usr_member',
			content_json::jsonb->'blocks' @> '[{"type":"attachment","attachmentId":"a"}]'::jsonb,
			EXISTS (SELECT 1 FROM workspace_events WHERE target_id='m' AND type='message.edited')
			FROM messages WHERE id='m'`, want).Scan(&kept, &file, &event); err != nil {
			t.Fatal(err)
		}
		if !kept || !file || !event {
			t.Fatalf("personal mention retained=%v attachment=%v event=%v", kept, file, event)
		}
	}
	if _, err := repo.EditMessage(ctx, "usr_owner", "m", MessageTextEdit{PlainText: "@所有人 周六"}, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	assertSaved("@所有人 周六[文件]")
	svc := NewService(repo)
	// Simulate devices that read the same version and servers whose clocks
	// coincide or move backwards. Only one new revision may commit.
	svc.now = func() time.Time { return now }
	router := chi.NewRouter()
	NewHTTPHandler(svc, stubActorResolver{actor: &auth.Actor{ID: "usr_owner", Kind: "human", Role: "owner"}}).Mount(router)
	patch := func(id, version string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		body := fmt.Sprintf(`{"plainText":"@所有人 **下午两点**","blocks":[{"type":"mention","userId":%q,"label":"所有人"},{"type":"text","text":" **下午两点**"}],"expectedEditedAt":%q}`, id, version)
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/messages/m", strings.NewReader(body)))
		return rec
	}
	previous := now.Add(time.Second).Format(time.RFC3339Nano)
	if rec := patch("usr_owner", previous); rec.Code != http.StatusBadRequest {
		t.Fatalf("redirected mention status = %d", rec.Code)
	}
	if rec := patch("usr_member", ""); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "v1.message_changed") {
		t.Fatalf("old initial version status = %d", rec.Code)
	}
	assertSaved("@所有人 周六[文件]")
	start := make(chan struct{})
	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() {
			<-start
			results <- patch("usr_member", previous)
		}()
	}
	close(start)
	successes, conflicts := 0, 0
	var ack struct {
		OK        bool      `json:"ok"`
		PlainText string    `json:"plainText"`
		EditedAt  time.Time `json:"editedAt"`
	}
	for range 2 {
		rec := <-results
		switch rec.Code {
		case http.StatusOK:
			successes++
			if err := json.NewDecoder(rec.Body).Decode(&ack); err != nil {
				t.Fatal(err)
			}
		case http.StatusConflict:
			conflicts++
		}
	}
	if successes != 1 || conflicts != 1 || !ack.OK || !ack.EditedAt.After(now.Add(time.Second)) {
		t.Fatalf("concurrent edits succeeded=%d conflicted=%d timestamp=%v", successes, conflicts, ack.EditedAt)
	}
	if ack.PlainText != "@所有人 下午两点[文件]" {
		t.Fatal("the edit receipt used Markdown source or omitted an attachment")
	}
	assertSaved(ack.PlainText)
	assertVersion := func() {
		t.Helper()
		var storedAt, eventAt time.Time
		var canonical bool
		var userID string
		var eventCount int
		if err := conn.QueryRow(ctx, `SELECT m.edited_at,
			(e.payload_json::jsonb #>> '{message,editedAt}')::timestamptz,
			e.payload_json::jsonb #>> '{message,content,blocks,0,userId}', COUNT(*) OVER (),
			e.payload_json::jsonb #>> '{message,plainText}'=m.plain_text AND m.content_json::jsonb #>> '{blocks,1,text}'=' **下午两点**'
			FROM messages m JOIN workspace_events e ON e.target_id=m.id
			WHERE m.id='m' AND e.type='message.edited' ORDER BY e.seq DESC LIMIT 1`).Scan(&storedAt, &eventAt, &userID, &eventCount, &canonical); err != nil {
			t.Fatal(err)
		}
		if !canonical || eventCount != 2 || userID != "usr_member" || !storedAt.Equal(ack.EditedAt) || !storedAt.Equal(eventAt) {
			t.Fatalf("unexpected event count=%d, target=%s or revision mismatch", eventCount, userID)
		}
	}
	assertVersion()
	exec(`INSERT INTO message_hidden_states (user_id, message_id, hidden_at) VALUES ('usr_owner', 'm', $1)`, now)
	if _, err := svc.EditMessage(ctx, "usr_owner", "m", MessageTextEdit{PlainText: "later"}); !errors.Is(err, ErrForbidden) {
		t.Fatal("a hidden message could still be edited")
	}
	exec(`DELETE FROM message_hidden_states WHERE user_id='usr_owner' AND message_id='m'`)
	exec(`UPDATE conversation_members SET removed_at=$1 WHERE user_id='usr_owner'`, now.Add(2*time.Second))
	if _, err := repo.EditMessage(ctx, "usr_owner", "m", MessageTextEdit{PlainText: "later"}, now.Add(3*time.Second)); !errors.Is(err, ErrForbidden) {
		t.Fatal("a former group member could still edit an old message")
	}
	assertVersion()
}

func TestPGEditedMessageVersionAfterHistoryAndReplay(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 4)
	if _, err := conn.Exec(ctx, `
		INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		VALUES ('m', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1',
			'{"format":"duallane.message+json;v=1","plainText":"初稿","blocks":[{"type":"text","text":"初稿"}]}',
			'初稿', $1)`, now); err != nil {
		t.Fatal(err)
	}
	svc := NewService(NewPGRepository(pool, "default"))
	svc.now = func() time.Time { return now.Add(123456789 * time.Nanosecond) }
	history := messages.NewService(messages.ServiceOptions{Repository: messages.NewPGRepository(pool), SpaceID: "default"})
	replay := events.NewService(events.ServiceOptions{Repository: events.NewPGRepository(pool), SpaceID: "default"})
	version := ""
	for i, source := range []string{"history", "replay", "history"} {
		confirmed, err := svc.EditMessage(ctx, "usr_owner", "m", MessageTextEdit{PlainText: fmt.Sprintf("第%d版", i+1), ExpectedEditedAt: &version})
		if err != nil {
			t.Fatalf("edit %d: %v", i+1, err)
		}
		rows, err := history.ListMessages(ctx, messages.ListOptions{ActorID: "usr_owner", ConversationID: "conv_grp_1", Limit: 5})
		if err != nil || len(rows) != 1 || rows[0].EditedAt == nil {
			t.Fatalf("history entries=%d, err=%v", len(rows), err)
		}
		result, err := replay.Replay(ctx, events.ReplayInput{ActorID: "usr_owner", LastSeq: int64(i)})
		if err != nil || len(result.Events) != 1 {
			t.Fatalf("replay entries=%d, err=%v", len(result.Events), err)
		}
		payload, err := json.Marshal(result.Events[0].Payload["message"])
		if err != nil {
			t.Fatal(err)
		}
		var event struct {
			EditedAt string `json:"editedAt"`
		}
		if err := json.Unmarshal(payload, &event); err != nil {
			t.Fatal(err)
		}
		fromHistory := *rows[0].EditedAt
		want := confirmed.EditedAt.Format(time.RFC3339Nano)
		if fromHistory != want || event.EditedAt != want {
			t.Fatalf("ack %q, history %q, replay %q", want, fromHistory, event.EditedAt)
		}
		version = fromHistory
		if source == "replay" {
			version = event.EditedAt
		}
	}
}

func TestPGConversationEditDoesNotModifyAnIndependentTopic(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 2)
	if _, err := conn.Exec(ctx, `
		INSERT INTO topics (id, space_id, conversation_id, title, description, created_by, status, allow_sync_to_group, revision, created_at, updated_at)
		VALUES ('topic', 'default', 'conv_grp_1', 'Planning', '', 'usr_owner', 'open', false, 1, NOW(), NOW());
		INSERT INTO topic_members (topic_id, user_id, joined_at, left_at) VALUES
			('topic', 'usr_owner', NOW(), NULL), ('topic', 'usr_member', NOW(), NOW());
		INSERT INTO messages (id, space_id, conversation_id, topic_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		VALUES ('topic-message', 'default', 'conv_grp_1', 'topic', 'usr_member', 'human', 'user', 'duallane.message+json;v=1',
			'{"format":"duallane.message+json;v=1","plainText":"原文","blocks":[{"type":"text","text":"原文"}]}',
			'原文', NOW())`); err != nil {
		t.Fatal(err)
	}
	repo := NewPGRepository(pool, "default")
	if _, err := repo.EditMessage(ctx, "usr_member", "topic-message", MessageTextEdit{PlainText: "修改"}, now); !errors.Is(err, ErrForbidden) {
		t.Fatalf("conversation route edited a separate topic: %v", err)
	}
	var unchanged bool
	if err := conn.QueryRow(ctx, `SELECT edited_at IS NULL AND plain_text='原文' AND NOT EXISTS
		(SELECT 1 FROM workspace_events WHERE target_id='topic-message')
		FROM messages WHERE id='topic-message'`).Scan(&unchanged); err != nil || !unchanged {
		t.Fatalf("unexpected write on rejected edit: %v", err)
	}
}
