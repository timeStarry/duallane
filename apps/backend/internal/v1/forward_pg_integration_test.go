//go:build postgres_integration

package v1

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/timestarry/duallane/apps/backend/internal/workspace/events"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

func TestPGForwardIsUnreadWithoutRetargetingOriginalMentions(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 4)
	for _, sql := range []string{
		`INSERT INTO conversations (id, space_id, type, title, created_by, created_at)
		 VALUES ('private_source_room', 'default', 'group', 'Source', 'usr_owner', $1)`,
		`INSERT INTO conversation_members (conversation_id, user_id, joined_at)
		 VALUES ('private_source_room', 'usr_owner', $1)`,
		`INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		 VALUES ('private_source_message', 'default', 'private_source_room', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1',
		   '{"format":"duallane.message+json;v=1","plainText":"@小禾 @所有人 请确认","blocks":[{"type":"mention","userId":"usr_member","label":"小禾"},{"type":"text","text":" @所有人 请确认"}]}',
		   '@小禾 @所有人 请确认', $1)`,
	} {
		if _, err := conn.Exec(ctx, sql, now); err != nil {
			t.Fatal(err)
		}
	}

	repo := NewPGRepository(pool, "default")
	sentAt := now.Add(time.Minute)
	ids, err := repo.ForwardMessages(ctx, "usr_owner", "conv_grp_1", []string{"private_source_message"}, sentAt)
	if err != nil || len(ids) != 1 {
		t.Fatalf("forwarded rows=%d, err=%v", len(ids), err)
	}
	bootstrap, err := repo.GetBootstrap(ctx, "usr_member", sentAt.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, conv := range bootstrap.Conversations {
		if conv.ID == "private_source_room" {
			t.Fatal("forward granted access to the original conversation")
		}
		if conv.ID == "conv_grp_1" {
			found = true
			if conv.UnreadCount != 1 || conv.MentionCount != 0 || conv.LastMessageID != ids[0] {
				t.Fatalf("unread=%d mentions=%d latest=%q", conv.UnreadCount, conv.MentionCount, conv.LastMessageID)
			}
		}
	}
	if !found {
		t.Fatal("target conversation missing")
	}

	history := messages.NewService(messages.ServiceOptions{Repository: messages.NewPGRepository(pool), SpaceID: "default"})
	rows, err := history.ListMessages(ctx, messages.ListOptions{ActorID: "usr_member", ConversationID: "conv_grp_1", Limit: 5})
	if err != nil || len(rows) != 1 {
		t.Fatalf("history entries=%d, err=%v", len(rows), err)
	}
	replay := events.NewService(events.ServiceOptions{Repository: events.NewPGRepository(pool), SpaceID: "default"})
	result, err := replay.Replay(ctx, events.ReplayInput{ActorID: "usr_member"})
	if err != nil || len(result.Events) != 1 {
		t.Fatalf("replayed entries=%d, err=%v", len(result.Events), err)
	}
	for name, row := range map[string]any{"history": rows[0], "replay": result.Events[0].Payload["message"]} {
		encoded, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		var got struct {
			ID        string `json:"id"`
			PlainText string `json:"plainText"`
			Forwarded bool   `json:"forwarded"`
		}
		if err := json.Unmarshal(encoded, &got); err != nil || !got.Forwarded || got.ID != ids[0] || got.PlainText != "@小禾 @所有人 请确认" {
			t.Fatalf("%s lost the forwarded message: id=%q forwarded=%t err=%v", name, got.ID, got.Forwarded, err)
		}
		if strings.Contains(string(encoded), "private_source_") || strings.Contains(string(encoded), "forwardedFrom") {
			t.Fatalf("%s disclosed private source metadata", name)
		}
	}
}
