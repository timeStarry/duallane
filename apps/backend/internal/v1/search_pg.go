package v1

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/botaccess"
	workspaceMessages "github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

const visibleConversationsSQL = `
	WITH viewer AS (
		SELECT sm.user_id FROM space_members sm
		WHERE sm.space_id = $2 AND sm.user_id = $1 AND sm.removed_at IS NULL
			AND sm.role IN ('owner', 'admin', 'member')
	), visible_conversations AS (
		SELECT c.id
		FROM viewer
		JOIN conversation_members cm ON cm.user_id = viewer.user_id AND cm.removed_at IS NULL
		JOIN conversations c ON c.id = cm.conversation_id AND c.space_id = $2
		WHERE ` + botaccess.DirectConversationVisibleSQL + `
	)
`

// A thread-only hit needs a root the viewer can actually open. Applying this
// before pagination keeps hidden replies out of both message and file results.
const visibleMessageSourceSQL = `
	m.space_id = $2 AND m.topic_id IS NULL AND m.deleted_at IS NULL AND m.recalled_at IS NULL
	AND NOT EXISTS (
		SELECT 1 FROM message_hidden_states h WHERE h.user_id = $1 AND h.message_id IN (m.id, m.thread_root_id)
	)
	AND (m.thread_root_id IS NULL OR EXISTS (
		SELECT 1 FROM messages root WHERE root.id = m.thread_root_id
			AND root.conversation_id = m.conversation_id AND root.space_id = m.space_id
			AND root.topic_id IS NULL AND root.deleted_at IS NULL AND root.recalled_at IS NULL
			AND (root.thread_root_id IS NULL OR root.also_send_to_channel)
	))
`

func escapeLikePattern(s string) string {
	return strings.NewReplacer(
		`\`, `\\`,
		`%`, `\%`,
		`_`, `\_`,
	).Replace(s)
}

func (r *PGRepository) Search(ctx context.Context, actorID, query, scope string, limit int) (SearchResponse, error) {
	return r.SearchWithOptions(ctx, actorID, SearchOptions{
		Query: query,
		Scope: scope,
		Limit: limit,
	})
}

func (r *PGRepository) SearchWithOptions(ctx context.Context, actorID string, opts SearchOptions) (SearchResponse, error) {
	resp := SearchResponse{
		Messages: []SearchMessageHit{},
		Files:    []SearchFileHit{},
	}
	query := strings.TrimSpace(opts.Query)
	scope := strings.TrimSpace(opts.Scope)
	if scope == "" {
		scope = "all"
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}
	offset := opts.Offset
	if offset < 0 {
		return SearchResponse{}, fmt.Errorf("%w: offset 不能为负数", ErrInvalidInput)
	}
	conversationID := strings.TrimSpace(opts.ConversationID)
	senderID := strings.TrimSpace(opts.SenderID)
	pattern := ""
	if query != "" {
		pattern = "%" + escapeLikePattern(query) + "%"
	}

	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return SearchResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if scope == "all" || scope == "messages" {
		rows, err := tx.Query(ctx, visibleConversationsSQL+`
			SELECT m.id, m.conversation_id, coalesce(m.thread_root_id, ''), coalesce(m.author_id, ''),
				coalesce(
					NULLIF(ur.remark, ''), NULLIF(u.nickname, ''), NULLIF(u.display_name, ''),
					CASE WHEN u.kind <> 'bot' AND u.github_login NOT LIKE '__duallane_%' THEN NULLIF(u.github_login, '') END,
					CASE WHEN m.author_kind = 'bot' THEN 'Bot' ELSE '成员' END
				), m.plain_text, m.created_at
			FROM messages m
			JOIN visible_conversations vc ON vc.id = m.conversation_id
			LEFT JOIN users u ON u.id = m.author_id
			LEFT JOIN user_remarks ur ON ur.owner_user_id = $1 AND ur.target_user_id = m.author_id
			WHERE `+visibleMessageSourceSQL+`
				AND ($3 = '' OR m.conversation_id = $3)
				AND ($4 = '' OR to_tsvector('simple', coalesce(m.plain_text, '')) @@ plainto_tsquery('simple', $4)
					OR m.plain_text ILIKE $5 ESCAPE '\')
				AND ($6 = '' OR m.author_id = $6)
			ORDER BY m.created_at DESC, m.id DESC
			LIMIT $7 OFFSET $8
		`, actorID, r.spaceID, conversationID, query, pattern, senderID, limit, offset)
		if err != nil {
			return SearchResponse{}, err
		}
		for rows.Next() {
			var hit SearchMessageHit
			var createdAt time.Time
			if err := rows.Scan(&hit.ID, &hit.ConversationID, &hit.ThreadRootID, &hit.AuthorID, &hit.AuthorName, &hit.PlainText, &createdAt); err != nil {
				rows.Close()
				return SearchResponse{}, err
			}
			hit.CreatedAt = createdAt.UTC().Format(time.RFC3339Nano)
			resp.Messages = append(resp.Messages, hit)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return SearchResponse{}, err
		}
	}
	if scope == "all" || scope == "files" {
		resp.Files, err = r.searchFiles(ctx, tx, actorID, conversationID, pattern, "all", limit, offset)
		if err != nil {
			return SearchResponse{}, err
		}
	}
	return resp, nil
}

// Resolve both historical source_message_id and reusable message_attachments
// in one pass. A hidden or inaccessible reference must not turn into a
// standalone file hit. Global search prefers the original source, while the
// conversation gallery is sorted by the latest visible use.
func (r *PGRepository) searchFiles(ctx context.Context, tx pgx.Tx, actorID, conversationID, pattern, kind string, limit, offset int) ([]SearchFileHit, error) {
	rows, err := tx.Query(ctx, visibleConversationsSQL+`
		, candidates AS (
			SELECT a.id, a.file_name, a.mime_type, a.byte_size, a.width, a.height, a.thumb_hash,
				a.created_at, a.source_message_id, a.conversation_id, a.visibility
			FROM attachments a CROSS JOIN viewer
			WHERE a.space_id = $2 AND a.status = 'available' AND `+workspaceMessages.VisibleMessageAttachmentSQL+`
				AND ($4 = '' OR a.file_name ILIKE $4 ESCAPE '\')
				AND ($5 = 'all' OR ($5 = 'image' AND a.mime_type LIKE 'image/%')
					OR ($5 = 'file' AND a.mime_type NOT LIKE 'image/%'))
		), sources AS (
			SELECT id AS attachment_id, source_message_id AS message_id FROM candidates WHERE source_message_id IS NOT NULL
			UNION ALL
			SELECT ma.attachment_id, ma.message_id FROM message_attachments ma JOIN candidates a ON a.id = ma.attachment_id
		), visible_refs AS (
			SELECT DISTINCT ON (a.id) a.id AS attachment_id, m.id, m.thread_root_id, m.conversation_id, m.created_at
			FROM sources s
			JOIN candidates a ON a.id = s.attachment_id
			JOIN messages m ON m.id = s.message_id
			JOIN visible_conversations vc ON vc.id = m.conversation_id
			WHERE `+visibleMessageSourceSQL+` AND ($3 = '' OR m.conversation_id = $3)
			ORDER BY a.id, CASE WHEN $3 = '' AND m.id = a.source_message_id THEN 0 ELSE 1 END,
				CASE WHEN $3 = '' AND m.conversation_id = a.conversation_id THEN 0 ELSE 1 END,
				m.created_at DESC, m.id DESC
		)
		SELECT a.id, a.file_name, a.mime_type, a.byte_size,
			coalesce(ref.conversation_id, CASE WHEN a.conversation_id IN (SELECT id FROM visible_conversations) THEN a.conversation_id END, ''),
			coalesce(ref.id, ''), coalesce(ref.thread_root_id, ''), a.width, a.height, coalesce(a.thumb_hash, ''),
			CASE WHEN $3 = '' THEN a.created_at ELSE ref.created_at END AS sort_time
		FROM candidates a
		LEFT JOIN visible_refs ref ON ref.attachment_id = a.id
		WHERE ref.id IS NOT NULL OR ($3 = '' AND a.source_message_id IS NULL
			AND NOT EXISTS (SELECT 1 FROM message_attachments ma WHERE ma.attachment_id = a.id))
		ORDER BY sort_time DESC, a.created_at DESC, a.id DESC
		LIMIT $6 OFFSET $7
	`, actorID, r.spaceID, conversationID, pattern, kind, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]SearchFileHit, 0, limit)
	for rows.Next() {
		var hit SearchFileHit
		var createdAt time.Time
		if err := rows.Scan(&hit.ID, &hit.FileName, &hit.MIMEType, &hit.ByteSize, &hit.ConversationID, &hit.SourceMessageID, &hit.ThreadRootID, &hit.Width, &hit.Height, &hit.ThumbHash, &createdAt); err != nil {
			return nil, err
		}
		hit.CreatedAt = createdAt.UTC().Format(time.RFC3339Nano)
		items = append(items, hit)
	}
	return items, rows.Err()
}

func (r *PGRepository) ListConversationMedia(ctx context.Context, actorID, conversationID, kind string, limit, offset int) (ConversationMediaResponse, error) {
	switch kind {
	case "", "all":
		kind = "all"
	case "image", "file":
	default:
		return ConversationMediaResponse{}, fmt.Errorf("%w: invalid media kind", ErrInvalidInput)
	}
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}
	if offset < 0 {
		return ConversationMediaResponse{}, fmt.Errorf("%w: offset 不能为负数", ErrInvalidInput)
	}

	tx, err := r.pool.BeginTx(ctx, pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	})
	if err != nil {
		return ConversationMediaResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := r.checkConversationAccessibleTx(ctx, tx, actorID, conversationID); err != nil {
		return ConversationMediaResponse{}, err
	}

	items, err := r.searchFiles(ctx, tx, actorID, conversationID, "", kind, limit+1, offset)
	if err != nil {
		return ConversationMediaResponse{}, err
	}
	hasMore := len(items) > limit
	if hasMore {
		items = items[:limit]
	}
	return ConversationMediaResponse{Items: items, HasMore: hasMore}, nil
}
