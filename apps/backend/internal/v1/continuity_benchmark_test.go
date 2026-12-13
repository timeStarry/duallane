//go:build postgres_integration && im_benchmark

package v1

import (
	"context"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/events"
)

// Opt in explicitly on disposable PostgreSQL. The timings have no threshold,
// and the historical lateral query exists only in this comparison.
func TestPGConversationReadComparison(t *testing.T) {
	setup, conn, pool, now := newConversationFixture(t, 1)
	seedRestrictedDirect(t, setup, conn, now)
	if _, err := conn.Exec(setup, `
		INSERT INTO topics (id, space_id, conversation_id, title, description, created_by, status, allow_sync_to_group, revision, created_at, updated_at)
		VALUES ('topic', 'default', 'conv_grp_1', 'Topic', '', 'usr_owner', 'open', false, 1, NOW(), NOW());
		INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		SELECT 'm-' || i, 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1',
			'{"format":"duallane.message+json;v=1","blocks":[{"type":"text","text":"sample"}],"plainText":"sample"}',
			'sample', NOW() + i * INTERVAL '1 second'
		FROM generate_series(1,2999) AS i;
		INSERT INTO message_hidden_states (user_id, message_id, hidden_at) VALUES ('usr_member', 'm-2990', NOW());
		UPDATE messages SET recalled_at = NOW() WHERE id = 'm-2980';
		UPDATE messages SET deleted_at = NOW() WHERE id = 'm-2970';
		UPDATE messages SET topic_id = 'topic' WHERE id = 'm-2960';
		INSERT INTO attachments (id, space_id, uploader_id, conversation_id, visibility, status, file_name, mime_type, byte_size, created_at)
		SELECT 'a-' || i, 'default', 'usr_owner', 'conv_grp_1', 'conversation', 'available', 'sample-' || i || '.png', 'image/png', 20, NOW()
		FROM generate_series(1,299) AS i;
		INSERT INTO message_attachments (message_id, attachment_id)
		SELECT 'm-' || i*10, 'a-' || i FROM generate_series(1,299) AS i;
		INSERT INTO attachments (id, space_id, uploader_id, conversation_id, source_message_id, visibility, status, file_name, mime_type, byte_size, created_at)
		VALUES ('private-file', 'default', 'usr_member', 'conv_search_private', 'msg_search_private', 'conversation', 'available', 'private.txt', 'text/plain', 9, NOW());
		INSERT INTO workspace_events (id, space_id, seq, type, actor_user_id, conversation_id, target_type, target_id, payload_json, created_at)
		SELECT 'e-' || i, 'default', i, 'message.created', 'usr_owner', 'conv_grp_1', 'message', 'm-' || i,
			json_build_object('conversationId','conv_grp_1','messageId','m-' || i), NOW()
		FROM generate_series(1,60) AS i;
		ANALYZE messages;
		ANALYZE attachments;
		ANALYZE message_attachments;
	`); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	const viewer, conversation = "usr_member", "conv_grp_1"
	repo := NewPGRepository(pool, "default")
	gallery := func(legacy bool) (any, error) {
		tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
		if err != nil {
			return nil, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if err := repo.checkConversationAccessibleTx(ctx, tx, viewer, conversation); err != nil {
			return nil, err
		}
		if legacy {
			return legacyGalleryPage(ctx, tx, repo.spaceID, conversation, viewer)
		}
		return repo.searchFiles(ctx, tx, viewer, conversation, "", "all", 31, 0)
	}
	got := compareConversationReads(t, "Gallery", gallery).([]SearchFileHit)
	if len(got) != 31 || got[0].SourceMessageID != "m-2950" || got[30].SourceMessageID != "m-2650" {
		t.Fatalf("unexpected gallery page or sentinel row, size=%d", len(got))
	}

	// Expose only the original interfaces to measure the same authorized
	// projection without the per-replay conversation snapshot.
	evRepo := events.NewPGRepository(pool)
	uncached := struct {
		events.Repository
		events.PayloadProjector
	}{evRepo, evRepo}
	oldService := events.NewService(events.ServiceOptions{Repository: uncached, SpaceID: repo.spaceID})
	newService := events.NewService(events.ServiceOptions{Repository: evRepo, SpaceID: repo.spaceID})
	replay := compareConversationReads(t, "Replay", func(legacy bool) (any, error) {
		service := newService
		if legacy {
			service = oldService
		}
		return service.Replay(ctx, events.ReplayInput{ActorID: viewer, Limit: 60})
	}).(events.ReplayResult)
	if len(replay.Events) != 60 || replay.HasMore || replay.SyncRequired {
		t.Fatalf("unexpected replay, size=%d", len(replay.Events))
	}
}

func compareConversationReads(t *testing.T, name string, read func(bool) (any, error)) any {
	t.Helper()
	const warmups, measured = 2, 5
	var samples [2][]time.Duration
	var first any
	for trial := range warmups + measured {
		for turn := range 2 {
			variant := (trial + turn) % 2
			start := time.Now()
			got, err := read(variant == 0)
			duration := time.Since(start)
			if err != nil {
				t.Fatal(err)
			}
			if first == nil {
				first = got
			} else if !reflect.DeepEqual(first, got) {
				t.Fatalf("%s projection differs on trial %d, variant %d", name, trial, variant)
			}
			if trial >= warmups {
				samples[variant] = append(samples[variant], duration)
			}
		}
	}
	for i, values := range samples {
		slices.Sort(values)
		t.Logf("%s %s median %s, sorted samples %v", name, []string{"baseline", "revised"}[i], values[measured/2], values)
	}
	return first
}

// The 909efac gallery query, with the same fields, sort and lookahead as the
// revised projection. Both paths run the same current membership check above.
func legacyGalleryPage(ctx context.Context, tx pgx.Tx, spaceID, conversationID, actorID string) ([]SearchFileHit, error) {
	rows, err := tx.Query(ctx, `
		SELECT a.id, a.file_name, a.mime_type, a.byte_size, $2::text, ref.id,
			a.width, a.height, coalesce(a.thumb_hash, ''), ref.created_at
		FROM attachments a
		JOIN LATERAL (
			SELECT m.id, m.created_at FROM messages m
			WHERE m.space_id = $1 AND m.conversation_id = $2 AND m.deleted_at IS NULL
				AND m.recalled_at IS NULL AND m.topic_id IS NULL
				AND NOT EXISTS (SELECT 1 FROM message_hidden_states h WHERE h.message_id = m.id AND h.user_id = $3)
				AND (m.id = a.source_message_id OR EXISTS (
					SELECT 1 FROM message_attachments ma WHERE ma.message_id = m.id AND ma.attachment_id = a.id
				))
			ORDER BY m.created_at DESC, m.id DESC
			LIMIT 1
		) ref ON TRUE
		WHERE a.space_id = $1 AND a.status = 'available'
		  AND ($4 = 'all' OR ($4 = 'image' AND a.mime_type LIKE 'image/%') OR ($4 = 'file' AND a.mime_type NOT LIKE 'image/%'))
		ORDER BY ref.created_at DESC, a.created_at DESC, a.id DESC
		LIMIT $5 OFFSET $6
	`, spaceID, conversationID, actorID, "all", 31, 0)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	page := make([]SearchFileHit, 0, 31)
	for rows.Next() {
		var hit SearchFileHit
		var createdAt time.Time
		if err := rows.Scan(&hit.ID, &hit.FileName, &hit.MIMEType, &hit.ByteSize, &hit.ConversationID, &hit.SourceMessageID, &hit.Width, &hit.Height, &hit.ThumbHash, &createdAt); err != nil {
			return nil, err
		}
		hit.CreatedAt = createdAt.UTC().Format(time.RFC3339Nano)
		page = append(page, hit)
	}
	return page, rows.Err()
}
