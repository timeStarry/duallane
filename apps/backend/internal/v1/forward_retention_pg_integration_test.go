//go:build postgres_integration

package v1

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

func seedConversationMessages(t *testing.T, ctx context.Context, conn *pgx.Conn, conversationID string, ids []string, now time.Time) {
	t.Helper()
	if _, err := conn.Exec(ctx, `
		INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		SELECT id, 'default', $1, 'usr_owner', 'human', 'user', 'duallane.message+json;v=1',
			json_build_object('format','duallane.message+json;v=1','plainText',id,
				'blocks',json_build_array(json_build_object('type','text','text',id)))::text,
			id, $3::timestamptz + n * interval '1 second'
		FROM unnest($2::text[]) WITH ORDINALITY AS source(id, n)
	`, conversationID, ids, now); err != nil {
		t.Fatal(err)
	}
}

func TestPGForwardBatchPreservesOrderAcrossHistoryBootstrapAndReadMarkers(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 2)
	repo := NewPGRepository(pool, "default")
	source, err := repo.GetOrCreateSavedConversation(ctx, "usr_owner", now)
	if err != nil {
		t.Fatal(err)
	}
	seedConversationMessages(t, ctx, conn, source, []string{"first", "second", "third"}, now)
	sources := []string{"third", "first", "third", "second", "first", "second", "third", "first", "second", "third", "first", "second"}
	sentAt := now.Add(time.Minute)
	ids, err := repo.ForwardMessages(ctx, "usr_owner", "conv_grp_1", sources, sentAt)
	if err != nil || len(ids) != len(sources) {
		t.Fatalf("batch size = %d, err = %v", len(ids), err)
	}
	history := messages.NewService(messages.ServiceOptions{Repository: messages.NewPGRepository(pool), SpaceID: "default"})
	checkPage := func(before, after string, start, end int) {
		t.Helper()
		rows, err := history.ListMessages(ctx, messages.ListOptions{
			ActorID: "usr_member", ConversationID: "conv_grp_1", Limit: end - start, Before: before, After: after,
		})
		if err != nil || len(rows) != end-start {
			t.Fatalf("page [%d,%d) size = %d, err = %v", start, end, len(rows), err)
		}
		for i, row := range rows {
			index := start + i
			createdAt, err := time.Parse(time.RFC3339Nano, row.CreatedAt)
			if err != nil || !createdAt.Equal(sentAt) || row.ID != ids[index] || row.PlainText != sources[index] ||
				row.CreationSeq == 0 || (i > 0 && row.CreationSeq <= rows[i-1].CreationSeq) {
				t.Fatalf("history position %d = %q seq %d, want source %q in submission order", index, row.PlainText, row.CreationSeq, sources[index])
			}
		}
	}
	checkPage("", "", 8, 12)
	checkPage(ids[8], "", 4, 8)
	checkPage("", ids[3], 4, 8)
	checkPage(ids[4], "", 0, 4)
	bootstrap, err := repo.GetBootstrap(ctx, "usr_member", sentAt)
	if err != nil {
		t.Fatal(err)
	}
	var group V1BootstrapConversation
	for _, item := range bootstrap.Conversations {
		if item.ID == "conv_grp_1" {
			group = item
		}
	}
	if group.LastMessageID != ids[11] || group.LastMessagePlainText != sources[11] || group.UnreadCount != 12 ||
		group.FirstUnreadMessageID == nil || *group.FirstUnreadMessageID != ids[0] {
		t.Fatalf("preview = %q, unread = %d, want the last forward and all 12 unread from the first", group.LastMessagePlainText, group.UnreadCount)
	}
	for _, index := range []int{3, 2, 11} {
		receipt, err := repo.MarkConversationRead(ctx, "usr_member", group.ID, ids[index], sentAt.Add(time.Second))
		anchor := max(index, 3)
		if err != nil || receipt.LastReadMessageID == nil || *receipt.LastReadMessageID != ids[anchor] || receipt.UnreadCount != int64(len(ids)-anchor-1) ||
			(anchor < 11 && (receipt.FirstUnreadMessageID == nil || *receipt.FirstUnreadMessageID != ids[anchor+1])) ||
			(anchor == 11 && receipt.FirstUnreadMessageID != nil) {
			t.Fatalf("read position %d: receipt = %+v, err = %v", index, receipt, err)
		}
	}
}

func TestPGForwardAndThreadRetentionProtectPinsAndIndependentTopics(t *testing.T) {
	for _, operation := range []string{"same conversation batch", "thread only", "also send to channel", "expired root"} {
		t.Run(operation, func(t *testing.T) {
			ctx, conn, pool, now := newConversationFixture(t, 2)
			repo := NewPGRepository(pool, "default")
			seedConversationMessages(t, ctx, conn, "conv_grp_1", []string{"pin", "in-topic", "older", "newer"}, now)
			if _, err := conn.Exec(ctx, `
				UPDATE conversations SET retention_count = 2 WHERE id = 'conv_grp_1';
				INSERT INTO topics (id, space_id, conversation_id, title, description, created_by, status, allow_sync_to_group, revision, created_at, updated_at)
				VALUES ('topic', 'default', 'conv_grp_1', 'Topic', '', 'usr_owner', 'open', false, 1, NOW(), NOW());
				UPDATE messages SET topic_id = 'topic' WHERE id = 'in-topic';
				INSERT INTO conversation_pinned_messages (conversation_id, message_id, pinned_by_user_id, created_at)
				VALUES ('conv_grp_1','pin','usr_owner',NOW())
			`); err != nil {
				t.Fatal(err)
			}
			sentAt := now.Add(time.Minute)
			var wantVisible, wantEvents []string
			if operation == "same conversation batch" {
				// A per-item cleanup would delete "older" before the second copy.
				ids, err := repo.ForwardMessages(ctx, "usr_owner", "conv_grp_1", []string{"newer", "older", "newer"}, sentAt)
				if err != nil || len(ids) != 3 {
					t.Fatalf("forwarded = %d, err = %v", len(ids), err)
				}
				wantVisible = ids[1:]
				wantEvents = []string{"message.created:" + ids[1], "message.created:" + ids[2]}
			} else {
				root := "newer"
				if operation == "expired root" {
					root = "older"
				}
				also := operation != "thread only"
				reply, err := repo.ReplyThread(ctx, "usr_member", root, "reply", "title", also, sentAt)
				if err != nil {
					t.Fatal(err)
				}
				wantVisible = []string{"newer", reply.ID}
				if root == "newer" {
					wantEvents = append(wantEvents, "message.edited:"+root)
				}
				if also {
					wantEvents = append(wantEvents, "message.created:"+reply.ID)
				}
			}
			var visible, events []string
			if err := conn.QueryRow(ctx, `
				SELECT ARRAY(SELECT id FROM messages WHERE deleted_at IS NULL ORDER BY created_at, id),
					ARRAY(SELECT type || ':' || target_id FROM workspace_events ORDER BY seq)
			`).Scan(&visible, &events); err != nil {
				t.Fatal(err)
			}
			wantVisible = append([]string{"pin", "in-topic"}, wantVisible...)
			if !slices.Equal(visible, wantVisible) || !slices.Equal(events, wantEvents) {
				t.Fatalf("visible = %v, events = %v, want %v and %v", visible, events, wantVisible, wantEvents)
			}
		})
	}
}

func TestPGThreadOnlyRejectsAnUnreachableReplyWithoutExpiringTheRoot(t *testing.T) {
	for _, sentAt := range []time.Duration{time.Minute, -time.Minute} {
		t.Run(sentAt.String(), func(t *testing.T) {
			ctx, conn, pool, now := newConversationFixture(t, 2)
			repo := NewPGRepository(pool, "default")
			seedConversationMessages(t, ctx, conn, "conv_grp_1", []string{"older", "newer"}, now)
			if _, err := conn.Exec(ctx, `UPDATE conversations SET retention_count = 2 WHERE id = 'conv_grp_1'`); err != nil {
				t.Fatal(err)
			}

			reply, err := repo.ReplyThread(ctx, "usr_member", "older", "reply", "title", false, now.Add(sentAt))
			if !errors.Is(err, ErrThreadRetention) || reply.ID != "" {
				t.Fatalf("unreachable reply returned id=%q, err=%v", reply.ID, err)
			}
			var visible []string
			var records, events int
			var title string
			if err := conn.QueryRow(ctx, `
				SELECT ARRAY(SELECT id FROM messages WHERE deleted_at IS NULL ORDER BY created_at, id),
					(SELECT count(*) FROM messages),
					(SELECT count(*) FROM workspace_events),
					(SELECT coalesce(thread_title, '') FROM messages WHERE id = 'older')
			`).Scan(&visible, &records, &events, &title); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(visible, []string{"older", "newer"}) || records != 2 || events != 0 || title != "" {
				t.Fatalf("failed reply left visible=%v, records=%d, events=%d, title=%q", visible, records, events, title)
			}
		})
	}
}

func TestPGConcurrentForwardAndThreadWritesShareConversationRetention(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 4)
	repo := NewPGRepository(pool, "default")
	seedConversationMessages(t, ctx, conn, "conv_grp_1", []string{"root"}, now)
	if _, err := conn.Exec(ctx, `
		UPDATE conversations SET retention_count = 2 WHERE id = 'conv_grp_1';
		INSERT INTO conversation_pinned_messages (conversation_id, message_id, pinned_by_user_id, created_at)
		VALUES ('conv_grp_1','root','usr_owner',NOW())
	`); err != nil {
		t.Fatal(err)
	}
	const writers = 6
	var ids [writers][]string
	var errs [writers]error
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range writers {
		wg.Go(func() {
			<-start
			at := now.Add(time.Duration(i+1) * time.Minute)
			if i%2 == 0 {
				reply, err := repo.ReplyThread(ctx, "usr_member", "root", fmt.Sprintf("reply-%d", i), "", true, at)
				ids[i], errs[i] = []string{reply.ID}, err
				return
			}
			ids[i], errs[i] = repo.ForwardMessages(ctx, "usr_owner", "conv_grp_1", []string{"root", "root"}, at)
		})
	}
	close(start)
	wg.Wait()
	for i, err := range errs {
		if err != nil || len(ids[i]) != 1+i%2 || !slices.IsSorted(ids[i]) {
			t.Fatalf("writer %d returned %v, err = %v", i, ids[i], err)
		}
	}
	var active []string
	if err := conn.QueryRow(ctx, `
		SELECT ARRAY(SELECT id FROM messages WHERE deleted_at IS NULL AND id <> 'root' ORDER BY created_at, id)
	`).Scan(&active); err != nil || !slices.Equal(active, ids[writers-1]) {
		t.Fatalf("concurrent retained rows = %v, want %v, err = %v", active, ids[writers-1], err)
	}
}
