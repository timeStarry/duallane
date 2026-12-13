//go:build postgres_integration

package v1

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/timestarry/duallane/apps/backend/internal/workspace/events"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

func TestPGBootstrapCreatesSavedConversationOnce(t *testing.T) {
	for _, maxConns := range []int32{1, 4} {
		t.Run(fmt.Sprintf("pool_%d", maxConns), func(t *testing.T) {
			ctx, conn, pool, now := newConversationFixture(t, maxConns)
			repo := NewPGRepository(pool, "default")
			// A first bootstrap used to hold its snapshot while waiting for a
			// second pool connection. Bound the old deadlock independently of
			// the fixture, so we can still verify the resulting rows.
			requestCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			const requests = 6
			var responses [requests]V1BootstrapResponse
			var errs [requests]error
			start := make(chan struct{})
			var wg sync.WaitGroup
			for i := range requests {
				wg.Go(func() {
					<-start
					responses[i], errs[i] = repo.GetBootstrap(requestCtx, "usr_member", now)
				})
			}
			close(start)
			wg.Wait()
			var savedID string
			for i, response := range responses {
				if errs[i] != nil {
					t.Fatalf("bootstrap %d: %v", i, errs[i])
				}
				found := 0
				for _, c := range response.Conversations {
					if c.Type != "saved" {
						continue
					}
					found++
					if c.ID == "" || (savedID != "" && savedID != c.ID) || c.DisplayTitle != "我的收藏" ||
						len(c.MemberIDs) != 1 || c.MemberIDs[0] != "usr_member" || c.Capabilities == nil || !c.Capabilities.CanPin {
						t.Fatalf("inconsistent saved conversation in bootstrap %d: %+v", i, c)
					}
					savedID = c.ID
				}
				if found != 1 {
					t.Fatalf("bootstrap %d returned %d saved conversations, want one", i, found)
				}
			}
			var count int
			if err := conn.QueryRow(ctx, `
				SELECT count(*) FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id
				WHERE c.type = 'saved' AND c.space_id = 'default' AND cm.user_id = 'usr_member'
			`).Scan(&count); err != nil || count != 1 {
				t.Fatalf("saved membership count = %d, err = %v", count, err)
			}
			if _, err := conn.Exec(ctx, "UPDATE space_members SET removed_at = NOW() WHERE user_id = 'usr_member'"); err != nil {
				t.Fatal(err)
			}
			if _, err := repo.GetOrCreateSavedConversation(ctx, "usr_member", now); !errors.Is(err, ErrForbidden) {
				t.Fatalf("saved conversation after membership removal: %v", err)
			}
		})
	}
}

func TestPGBootstrapLastMessageIDFollowsViewerPreview(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 1)
	repo := NewPGRepository(pool, "default")
	assertPreview := func(viewer, id, text, sender string) {
		t.Helper()
		data, err := repo.GetBootstrap(ctx, viewer, now)
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range data.Conversations {
			if c.ID != "conv_grp_1" {
				continue
			}
			if c.LastMessageID != id || c.LastMessagePlainText != text || c.LastMessageSenderID != sender ||
				(c.LastMessageAt != nil) != (id != "") || (sender == "" && c.LastMessageSenderName != "") {
				t.Fatalf("preview for %s = %+v, want id %q, text %q, sender %q", viewer, c, id, text, sender)
			}
			return
		}
		t.Fatalf("group missing from bootstrap for %s", viewer)
	}

	assertPreview("usr_member", "", "", "")
	if _, err := conn.Exec(ctx, `
		INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		VALUES ('first', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', 'Earlier', $1),
			('last', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', 'Latest', $2)
	`, now, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	assertPreview("usr_member", "last", "Latest", "usr_owner")
	if _, err := conn.Exec(ctx, `
		UPDATE messages SET recalled_at = NOW() WHERE id = 'first';
		INSERT INTO message_hidden_states (user_id, message_id, hidden_at) VALUES ('usr_member', 'last', NOW())
	`); err != nil {
		t.Fatal(err)
	}
	assertPreview("usr_owner", "last", "Latest", "usr_owner")
	assertPreview("usr_member", "first", "消息已撤回", "")
	if _, err := conn.Exec(ctx, `
		UPDATE messages SET recalled_at = NOW() WHERE id = 'last';
		INSERT INTO message_hidden_states (user_id, message_id, hidden_at) VALUES ('usr_member', 'first', NOW())
	`); err != nil {
		t.Fatal(err)
	}
	assertPreview("usr_owner", "last", "消息已撤回", "")
	assertPreview("usr_member", "", "", "")
}

func TestPGRestrictedDirectConversationStaysPrivateAcrossReads(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 1)
	seedRestrictedDirect(t, ctx, conn, now)
	if _, err := conn.Exec(ctx, `
		INSERT INTO attachments (id, space_id, uploader_id, conversation_id, source_message_id, visibility, status, file_name, mime_type, byte_size, created_at)
		VALUES ('private-file', 'default', 'usr_member', 'conv_search_private', 'msg_search_private', 'conversation', 'available', 'private.txt', 'text/plain', 9, NOW());
		INSERT INTO workspace_events (id, space_id, seq, type, actor_user_id, conversation_id, target_type, target_id, payload_json, created_at)
		VALUES
			('evt', 'default', 1, 'conversation.typing', 'usr_owner', 'conv_search_private', 'user', 'usr_owner', '{"userId":"usr_owner","state":"typing"}', NOW()),
			('evt2', 'default', 2, 'conversation.notification_updated', 'usr_member', 'conv_search_private', 'user', 'usr_member', '{"notificationLevel":"muted"}', NOW()),
			('evt3', 'default', 3, 'attachment.available', 'usr_member', 'conv_search_private', 'attachment', 'private-file', '{"attachmentId":"private-file"}', NOW())
	`); err != nil {
		t.Fatal(err)
	}
	repo := NewPGRepository(pool, "default")
	replay := events.NewService(events.ServiceOptions{Repository: events.NewPGRepository(pool), SpaceID: "default"})
	history := messages.NewService(messages.ServiceOptions{Repository: messages.NewPGRepository(pool), SpaceID: "default"})
	svc := NewService(repo).WithEventReplay(replay)
	for _, actor := range []string{"usr_member", "usr_owner"} {
		want := 0
		if actor == "usr_owner" {
			want = 1
		}
		page, err := svc.SyncDelta(ctx, actor, 0)
		if err != nil || len(page.Events) != 2*want {
			t.Errorf("HTTP sync for %s: events=%d, err=%v", actor, len(page.Events), err)
		}
		stream, err := replay.Replay(ctx, events.ReplayInput{ActorID: actor})
		if err != nil || len(stream.Events) != 2*want {
			t.Errorf("realtime replay for %s: events=%d, err=%v", actor, len(stream.Events), err)
		}
		for _, conv := range []string{"", "conv_search_private"} {
			hits, err := repo.SearchWithOptions(ctx, actor, SearchOptions{Query: "private", Scope: "all", ConversationID: conv})
			if err != nil || len(hits.Files) != want || len(hits.Messages) != want {
				t.Errorf("search for %s in %q: messages=%d, files=%d, err=%v", actor, conv, len(hits.Messages), len(hits.Files), err)
			}
		}
		for _, anchor := range []string{"", "msg_search_private"} {
			rows, err := history.ListMessages(ctx, messages.ListOptions{ActorID: actor, ConversationID: "conv_search_private", Around: anchor})
			var denial *messages.Error
			if len(rows) != want || (want == 0 && (!errors.As(err, &denial) || denial.Code != messages.CodeConversationNotFound)) || (want != 0 && err != nil) {
				t.Errorf("history for %s around %q: rows=%d, err=%v", actor, anchor, len(rows), err)
			}
		}
		_, err = repo.GetThread(ctx, actor, "msg_search_private")
		if (want == 0 && !errors.Is(err, ErrNotFound)) || (want != 0 && err != nil) {
			t.Errorf("thread for %s: %v", actor, err)
		}
	}
	if _, err := repo.ReplyThread(ctx, "usr_member", "msg_search_private", "not allowed", "", false, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("reply after direct permission revoked: %v", err)
	}
	if _, err := repo.ListConversationThreads(ctx, "usr_member", "conv_search_private"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("thread list after direct permission revoked: %v", err)
	}
	if _, err := repo.ListConversationMedia(ctx, "usr_member", "conv_search_private", "all", 20, 0); !errors.Is(err, ErrForbidden) {
		t.Fatalf("gallery after direct permission revoked: %v", err)
	}
	// Historical payloads may contain snapshots. Never use one as a fallback
	// for a deleted message, or resolve a reference from another conversation.
	if _, err := conn.Exec(ctx, `
		INSERT INTO workspace_events (id, space_id, seq, type, actor_user_id, conversation_id, target_type, target_id, payload_json, created_at)
		VALUES
			('evt4', 'default', 4, 'message.edited', 'usr_owner', 'conv_grp_1', 'message', 'gone', '{"messageId":"gone","message":{"id":"gone","plainText":"obsolete"}}', NOW()),
			('evt5', 'default', 5, 'message.edited', 'usr_owner', 'conv_grp_1', 'message', 'msg_search_private', '{"messageId":"msg_search_private"}', NOW())
	`); err != nil {
		t.Fatal(err)
	}
	delta, err := svc.SyncDelta(ctx, "usr_member", 3)
	if err != nil {
		t.Fatal(err)
	}
	for _, ev := range delta.Events {
		if ev.Payload["message"] != nil {
			t.Fatalf("stale or cross-conversation message in event %d", ev.Seq)
		}
	}
}

func TestPGThreadHistoryHidesPersonalExclusionsAndPreservesSource(t *testing.T) {
	ctx, conn, pool, _ := newConversationFixture(t, 1)
	if _, err := conn.Exec(ctx, `
		INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, thread_root_id, created_at)
		VALUES ('root', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', 'Discussion', NULL, NOW()),
			('reply', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', 'visible thread', 'root', NOW()),
			('hidden', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', 'hidden thread', 'root', NOW() + INTERVAL '1 second');
		INSERT INTO message_hidden_states (user_id, message_id, hidden_at) VALUES ('usr_member', 'hidden', NOW());
		INSERT INTO attachments (id, space_id, uploader_id, conversation_id, source_message_id, visibility, status, file_name, mime_type, byte_size, created_at)
		VALUES ('direct', 'default', 'usr_owner', 'conv_grp_1', 'reply', 'conversation', 'available', 'thread.pdf', 'application/pdf', 10, NOW()),
			('linked', 'default', 'usr_owner', 'conv_grp_1', NULL, 'conversation', 'available', 'thread.png', 'image/png', 11, NOW()),
			('hidden-file', 'default', 'usr_owner', 'conv_grp_1', 'hidden', 'conversation', 'available', 'hidden-thread.pdf', 'application/pdf', 12, NOW());
		INSERT INTO message_attachments (message_id, attachment_id)
		VALUES ('reply', 'linked'), ('hidden', 'linked'), ('reply', 'direct'), ('hidden', 'hidden-file')
	`); err != nil {
		t.Fatal(err)
	}
	repo := NewPGRepository(pool, "default")
	msgRepo := messages.NewPGRepository(pool)
	assertSources := func(hits []SearchFileHit) {
		t.Helper()
		if len(hits) != 2 || hits[0].ID == hits[1].ID {
			t.Fatalf("want two unique visible sources, got %+v", hits)
		}
		for _, hit := range hits {
			if hit.SourceMessageID != "reply" || hit.ConversationID != "conv_grp_1" || hit.ThreadRootID != "root" {
				t.Fatalf("wrong attachment source: %+v", hit)
			}
		}
	}
	for _, conversationID := range []string{"conv_grp_1", ""} {
		hits, err := repo.SearchWithOptions(ctx, "usr_member", SearchOptions{Query: "thread", Scope: "all", ConversationID: conversationID})
		if err != nil || len(hits.Messages) != 1 || hits.Messages[0].ID != "reply" || hits.Messages[0].ThreadRootID != "root" {
			t.Fatalf("thread hits = %+v, err = %v", hits.Messages, err)
		}
		assertSources(hits.Files)
	}
	media, err := repo.ListConversationMedia(ctx, "usr_member", "conv_grp_1", "all", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	assertSources(media.Items)
	for kind, id := range map[string]string{"image": "linked", "file": "direct"} {
		page, err := repo.ListConversationMedia(ctx, "usr_member", "conv_grp_1", kind, 1, 0)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != id || page.HasMore {
			t.Fatalf("gallery filter %s: %+v, err = %v", kind, page, err)
		}
	}
	for offset, want := range media.Items {
		page, err := repo.ListConversationMedia(ctx, "usr_member", "conv_grp_1", "all", 1, offset)
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != want.ID || page.HasMore != (offset == 0) {
			t.Fatalf("gallery page %d: %+v, err = %v", offset, page, err)
		}
	}
	thread, err := repo.GetThread(ctx, "usr_member", "root")
	if err != nil || len(thread.Replies) != 1 || thread.Replies[0].ID != "reply" {
		t.Fatalf("member replies = %+v, err = %v", thread.Replies, err)
	}
	summaries, err := msgRepo.ListMessageThreadSummaries(ctx, "default", "usr_member", []string{"root"})
	if err != nil || summaries["root"].ReplyCount != 1 || len(summaries["root"].RecentReplies) != 1 || summaries["root"].RecentReplies[0].ID != "reply" {
		t.Fatalf("member thread preview = %+v, err = %v", summaries, err)
	}
	threads, err := repo.ListConversationThreads(ctx, "usr_member", "conv_grp_1")
	if err != nil || len(threads) != 1 || threads[0].ReplyCount != 1 || threads[0].LastPlainText != "visible thread" {
		t.Fatalf("thread list = %+v, err = %v", threads, err)
	}
	if _, err := conn.Exec(ctx, "INSERT INTO message_hidden_states (user_id, message_id, hidden_at) VALUES ('usr_member', 'root', NOW())"); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetThread(ctx, "usr_member", "root"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("hidden thread root: %v", err)
	}
	hits, err := repo.SearchWithOptions(ctx, "usr_member", SearchOptions{Query: "thread", Scope: "all"})
	if err != nil || len(hits.Messages) != 0 || len(hits.Files) != 0 {
		t.Fatalf("hidden root results = %+v, err = %v", hits, err)
	}
	history := messages.NewService(messages.ServiceOptions{Repository: msgRepo, SpaceID: "default"})
	rows, err := history.ListMessages(ctx, messages.ListOptions{ActorID: "usr_member", ConversationID: "conv_grp_1", Around: "root"})
	if err != nil || len(rows) != 0 {
		t.Fatalf("hidden anchor returned %d rows, err = %v", len(rows), err)
	}
	owner, err := repo.GetThread(ctx, "usr_owner", "root")
	if err != nil || len(owner.Replies) != 2 {
		t.Fatalf("personal exclusion affected the owner: size=%d, err=%v", len(owner.Replies), err)
	}
}

func TestPGSyncDeltaFiltersBeforePagingAndResetsExpiredCursors(t *testing.T) {
	ctx, conn, pool, _ := newConversationFixture(t, 1)
	if _, err := conn.Exec(ctx, `
		INSERT INTO topics (id, space_id, conversation_id, title, description, created_by, status, allow_sync_to_group, revision, created_at, updated_at)
		VALUES ('topic', 'default', 'conv_grp_1', 'History', '', 'usr_owner', 'open', false, 1, NOW(), NOW());
		INSERT INTO topic_members (topic_id, user_id, joined_at, left_at) VALUES
			('topic', 'usr_owner', NOW(), NULL), ('topic', 'usr_member', NOW(), NOW());
		INSERT INTO workspace_events (id, space_id, seq, type, actor_user_id, conversation_id, target_type, target_id, payload_json, created_at)
		VALUES
			('evt1', 'default', 1, 'transfer.rejected', 'usr_owner', NULL, 'transfer', 'private', '{"direction":"upload","message":"quota reached","private":true}', NOW()),
			('evt2', 'default', 2, 'conversation.notification_updated', 'usr_owner', 'conv_grp_1', 'user', 'usr_owner', '{"notificationLevel":"muted"}', NOW()),
			('evt3', 'default', 3, 'topic.message.created', 'usr_owner', 'conv_grp_1', 'topic_message', 'reply', '{"topicId":"topic","topicMessageId":"reply"}', NOW()),
			('evt4', 'default', 4, 'conversation.read', 'usr_owner', 'conv_grp_1', 'user', 'usr_owner', '{"conversationId":"conv_grp_1","userId":"usr_owner","unreadCount":8,"private":true}', NOW());
		INSERT INTO workspace_events (id, space_id, seq, type, actor_user_id, target_type, target_id, payload_json, created_at)
		SELECT 'evt' || i, 'default', i, 'emote.settings.updated', 'usr_owner', 'user',
		       CASE WHEN i % 2 = 0 THEN 'usr_member' ELSE 'usr_owner' END, '{"private":true}', NOW()
		FROM generate_series(5,404) AS i
	`); err != nil {
		t.Fatal(err)
	}
	replay := events.NewService(events.ServiceOptions{Repository: events.NewPGRepository(pool), SpaceID: "default"})
	svc := NewService(NewPGRepository(pool, "default")).WithEventReplay(replay)
	first, err := svc.SyncDelta(ctx, "usr_member", 0)
	if err != nil {
		t.Fatal(err)
	}
	if first.CurrentSeq != 404 || !first.HasMore || first.ResetRequired || len(first.Events) != 200 {
		t.Fatalf("first page: current=%d, more=%v, reset=%v, size=%d", first.CurrentSeq, first.HasMore, first.ResetRequired, len(first.Events))
	}
	for i, event := range first.Events {
		if event.Seq != int64(4+2*i) || event.Payload["private"] != nil || event.Payload["unreadCount"] != nil {
			t.Fatalf("unexpected event at %d: seq=%d, type=%s", i, event.Seq, event.Type)
		}
	}
	if ev := first.Events[0]; ev.ConversationID != "conv_grp_1" || ev.Payload["userId"] != "usr_owner" || ev.CreatedAt == "" {
		t.Fatalf("incomplete visible event: %+v", ev)
	}
	second, err := svc.SyncDelta(ctx, "usr_member", first.Events[199].Seq)
	if err != nil || second.HasMore || second.ResetRequired || len(second.Events) != 1 || second.Events[0].Seq != 404 {
		t.Fatalf("second page = %+v, err = %v", second, err)
	}
	owner, err := svc.SyncDelta(ctx, "usr_owner", 0)
	if err != nil || len(owner.Events) < 3 || owner.Events[0].Seq != 1 || owner.Events[1].Seq != 2 || owner.Events[2].Seq != 3 {
		t.Fatalf("owner missed private, notification or topic event: size=%d, err=%v", len(owner.Events), err)
	}
	if owner.Events[0].Payload["message"] != "quota reached" || owner.Events[0].Payload["private"] != nil {
		t.Fatal("transfer rejection should retain only its public fields")
	}
	if _, err := conn.Exec(ctx, "DELETE FROM workspace_events WHERE seq < 4"); err != nil {
		t.Fatal(err)
	}
	for _, since := range []int64{0, 405} {
		page, err := svc.SyncDelta(ctx, "usr_member", since)
		if err != nil || !page.ResetRequired || page.HasMore || page.Events == nil || len(page.Events) != 0 || page.CurrentSeq != 404 {
			t.Fatalf("cursor %d: reset=%v, size=%d, err=%v", since, page.ResetRequired, len(page.Events), err)
		}
	}
	if _, err := conn.Exec(ctx, "UPDATE space_members SET removed_at = NOW() WHERE user_id = 'usr_member'"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SyncDelta(ctx, "usr_member", 403); !errors.Is(err, ErrForbidden) {
		t.Fatalf("sync after membership removal: %v", err)
	}
}

func TestPGForwardingAndPinsRequireVisibleSources(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 1)
	seedRestrictedDirect(t, ctx, conn, now)
	repo := NewPGRepository(pool, "default")
	saved, err := repo.GetOrCreateSavedConversation(ctx, "usr_member", now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `
		INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		SELECT id, 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', id, NOW()
		FROM unnest(ARRAY['visible','hidden','recalled','deleted','thread-only','also-sent']) AS id;
		UPDATE messages SET recalled_at = NOW() WHERE id = 'recalled';
		UPDATE messages SET deleted_at = NOW() WHERE id = 'deleted';
		UPDATE messages SET thread_root_id = 'visible', also_send_to_channel = (id = 'also-sent')
			WHERE id IN ('thread-only', 'also-sent');
		INSERT INTO message_hidden_states (user_id, message_id, hidden_at) VALUES ('usr_member', 'hidden', NOW());
		INSERT INTO attachments (id, space_id, uploader_id, conversation_id, source_message_id, visibility, status, file_name, mime_type, byte_size, created_at)
		VALUES ('shared', 'default', 'usr_owner', 'conv_grp_1', 'visible', 'conversation', 'available', 'shared.png', 'image/png', 11, NOW()),
			('mine', 'default', 'usr_member', 'conv_grp_1', 'visible', 'conversation', 'available', 'mine.png', 'image/png', 11, NOW());
		INSERT INTO message_attachments (message_id, attachment_id) VALUES ('visible', 'shared'), ('visible', 'mine')
	`); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, actor, conversation, id string
		wantPin, wantForward          error
	}{
		{"timeline", "usr_member", "conv_grp_1", "visible", nil, nil},
		{"sent to timeline", "usr_member", "conv_grp_1", "also-sent", nil, nil},
		{"thread only", "usr_member", "conv_grp_1", "thread-only", ErrNotFound, nil},
		{"personal exclusion", "usr_member", "conv_grp_1", "hidden", ErrNotFound, ErrNotFound},
		{"visible to peer", "usr_owner", "conv_grp_1", "hidden", nil, nil},
		{"recalled", "usr_member", "conv_grp_1", "recalled", ErrNotFound, ErrNotFound},
		{"deleted", "usr_member", "conv_grp_1", "deleted", ErrNotFound, ErrNotFound},
		{"bot policy", "usr_member", "conv_search_private", "msg_search_private", ErrForbidden, ErrNotFound},
		{"bot owner", "usr_owner", "conv_search_private", "msg_search_private", nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for range 2 {
				if err := repo.PinMessage(ctx, tc.actor, tc.conversation, tc.id, now); !errors.Is(err, tc.wantPin) {
					t.Fatalf("pin: %v, want %v", err, tc.wantPin)
				}
			}
			if tc.name == "visible to peer" {
				bootstrap, err := repo.GetBootstrap(ctx, "usr_member", now)
				if err != nil {
					t.Fatal(err)
				}
				for _, c := range bootstrap.Conversations {
					if c.ID == "conv_grp_1" && len(c.PinnedMessageIDs) != 0 {
						t.Fatalf("hidden pin returned in bootstrap: %v", c.PinnedMessageIDs)
					}
				}
			}
			for range 2 {
				if err := repo.UnpinMessage(ctx, tc.actor, tc.conversation, tc.id); !errors.Is(err, tc.wantPin) {
					t.Fatalf("unpin: %v, want %v", err, tc.wantPin)
				}
			}
			ids, err := repo.ForwardMessages(ctx, tc.actor, "conv_grp_1", []string{tc.id}, now)
			if !errors.Is(err, tc.wantForward) || (tc.wantForward == nil && len(ids) != 1) {
				t.Fatalf("forward: %d created, err=%v, want %v", len(ids), err, tc.wantForward)
			}
		})
	}
	if _, err := repo.ForwardMessages(ctx, "usr_member", "conv_search_private", []string{"visible"}, now); !errors.Is(err, ErrForbidden) {
		t.Fatalf("forward to restricted destination: %v", err)
	}
	if _, err := repo.ForwardMessages(ctx, "usr_member", saved, []string{"visible", "hidden"}, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("partially visible batch: %v", err)
	}
	var count int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM messages WHERE conversation_id = $1", saved).Scan(&count); err != nil || count != 0 {
		t.Fatalf("rejected batch left %d messages, err=%v", count, err)
	}
	ids, err := repo.ForwardMessages(ctx, "usr_member", saved, []string{"visible"}, now)
	if err != nil || len(ids) != 1 {
		t.Fatalf("forward to saved: %d created, err=%v", len(ids), err)
	}
	hits, err := repo.ListConversationMedia(ctx, "usr_member", saved, "all", 10, 0)
	if err != nil || len(hits.Items) != 2 || hits.Items[0].SourceMessageID != ids[0] || hits.Items[0].ConversationID != saved {
		t.Fatalf("forwarded file source: %+v, err=%v", hits, err)
	}
	// A forwarded reference must not extend object access past departure
	// from the original group. The viewer still owns one of the two uploads.
	if _, err := conn.Exec(ctx, `UPDATE conversation_members SET removed_at = NOW()
		WHERE conversation_id = 'conv_grp_1' AND user_id = 'usr_member'`); err != nil {
		t.Fatal(err)
	}
	hits, err = repo.ListConversationMedia(ctx, "usr_member", saved, "all", 10, 0)
	if err != nil || len(hits.Items) != 1 || hits.Items[0].ID != "mine" {
		t.Fatalf("forwarded file after leaving origin: %+v, err=%v", hits, err)
	}
	history := messages.NewService(messages.ServiceOptions{Repository: messages.NewPGRepository(pool), SpaceID: "default"})
	window, err := history.ListMessages(ctx, messages.ListOptions{ActorID: "usr_member", ConversationID: saved, Around: ids[0]})
	if err != nil || len(window) != 1 || len(window[0].Attachments) != 1 || window[0].Attachments[0].ID != "mine" {
		t.Fatalf("forwarded history metadata after leaving origin: count=%d, err=%v", len(window), err)
	}
	var eventID string
	if err := conn.QueryRow(ctx, "SELECT id FROM workspace_events WHERE type='message.created' AND target_id=$1", ids[0]).Scan(&eventID); err != nil {
		t.Fatal(err)
	}
	replay := events.NewService(events.ServiceOptions{Repository: events.NewPGRepository(pool), SpaceID: "default"})
	event, err := replay.GetForActor(ctx, "usr_member", eventID)
	if err != nil || event == nil {
		t.Fatalf("forwarded event after leaving origin: %v", err)
	}
	assertOwnFile := func(value any) {
		t.Helper()
		payload, _ := value.(map[string]any)
		files, _ := payload["attachments"].([]any)
		if len(files) != 1 {
			t.Fatalf("projected %d files, want only own upload", len(files))
		}
		file, _ := files[0].(map[string]any)
		if file["id"] != "mine" {
			t.Fatal("forwarded metadata exposed a peer's upload")
		}
	}
	assertOwnFile(event.Payload["message"])
	conversation, _ := event.Payload["conversation"].(map[string]any)
	latest, _ := conversation["latestMessages"].([]any)
	if len(latest) != 1 {
		t.Fatalf("latest saved messages = %d", len(latest))
	}
	assertOwnFile(latest[0])
}
