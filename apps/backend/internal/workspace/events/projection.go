package events

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/timestarry/duallane/apps/backend/internal/workspace/auth"
	workspaceConversations "github.com/timestarry/duallane/apps/backend/internal/workspace/conversations"
	workspaceMessages "github.com/timestarry/duallane/apps/backend/internal/workspace/messages"
)

type conversationProjectionKey struct {
	spaceID, actorID, conversationID string
}

type replayProjector struct {
	*PGRepository
	conversations map[conversationProjectionKey]map[string]any
}

func (r *PGRepository) newReplayProjector() PayloadProjector {
	return &replayProjector{PGRepository: r, conversations: make(map[conversationProjectionKey]map[string]any)}
}

func (p *replayProjector) conversation(ctx context.Context, spaceID string, actor *auth.Actor, conversationID string) (map[string]any, error) {
	key := conversationProjectionKey{spaceID, actorID(actor), conversationID}
	if cached, ok := p.conversations[key]; ok {
		return cached, nil
	}
	value, err := p.publicConversationPayload(ctx, spaceID, actor, conversationID)
	if err == nil && value != nil && p.conversations != nil {
		p.conversations[key] = value
	}
	return value, err
}

// ProjectEventPayload refreshes references whose public shape depends on
// current state. The returned map is still passed through service.go's
// allowlist, so database rows never become transport JSON directly.
func (r *PGRepository) ProjectEventPayload(ctx context.Context, actor *auth.Actor, event EventRecord, payload map[string]any) (map[string]any, error) {
	return (&replayProjector{PGRepository: r}).ProjectEventPayload(ctx, actor, event, payload)
}

func (r *replayProjector) ProjectEventPayload(ctx context.Context, actor *auth.Actor, event EventRecord, payload map[string]any) (map[string]any, error) {
	if r.PGRepository == nil || r.pool == nil {
		return nil, internalError("project workspace event", errors.New("workspace postgres pool is required"))
	}
	projected := clonePayload(payload)
	// Persisted snapshots predate the viewer's current permissions and may
	// outlive the referenced rows. Only use freshly projected objects.
	switch event.Type {
	case "workspace.member_joined", "workspace.member_updated", "conversation.member_added":
		delete(projected, "member")
		userID := stringField(projected, "userId")
		if userID == "" {
			userID = pointerString(event.TargetID)
		}
		if userID != "" {
			member, err := r.publicMemberPayload(ctx, event.SpaceID, actor, userID)
			if err != nil {
				return nil, err
			}
			if member != nil {
				projected["member"] = member
			}
		}
	case "conversation.created", "conversation.updated", "conversation.notification_updated":
		delete(projected, "conversation")
		conversationID := stringField(projected, "conversationId")
		if conversationID == "" {
			conversationID = pointerString(event.ConversationID)
		}
		if conversationID != "" {
			conversation, err := r.conversation(ctx, event.SpaceID, actor, conversationID)
			if err != nil {
				return nil, err
			}
			if conversation != nil {
				projected["conversation"] = conversation
			}
		}
	case "conversation.read":
		if actor != nil && actor.ID == stringField(projected, "userId") {
			conversationID := stringField(projected, "conversationId")
			reader := workspaceConversations.NewPGRepository(r.pool)
			record, err := reader.GetVisibleConversationRecord(ctx, event.SpaceID, actor.ID, conversationID)
			if err != nil {
				return nil, internalError("project workspace read event", err)
			}
			if record != nil {
				projected["unreadCount"] = record.UnreadCount
				projected["mentionCount"] = record.MentionCount
				projected["firstUnreadMessageId"] = nil
				if record.FirstUnreadMessageID != nil {
					projected["firstUnreadMessageId"] = *record.FirstUnreadMessageID
				}
				projected["lastReadMessageId"] = nil
				if record.LastReadMessageID != nil {
					projected["lastReadMessageId"] = *record.LastReadMessageID
				}
				if record.LastReadSeq != nil {
					projected["lastReadSeq"] = *record.LastReadSeq
				}
				if record.LastReadAt != nil {
					projected["readAt"] = record.LastReadAt.UTC().Format(time.RFC3339Nano)
				}
			}
		}
	case "reaction.added", "reaction.removed":
		// Reaction events persist references only. Hydrate the current viewer's
		// names and selected state, just as the Node replay projector does.
		projected["reactions"] = []any{}
		messageID := stringField(projected, "messageId")
		conversationID := pointerString(event.ConversationID)
		if conversationID == "" {
			conversationID = stringField(projected, "conversationId")
		}
		if messageID != "" && conversationID != "" && actor != nil {
			reactions, err := r.publicMessageReactions(ctx, event.SpaceID, actor, conversationID, messageID)
			if err != nil {
				return nil, err
			}
			projected["reactions"] = reactions
		}
	case "message.created", "message.recalled", "message.edited":
		delete(projected, "message")
		delete(projected, "conversation")
		conversationID := pointerString(event.ConversationID)
		if conversationID == "" {
			conversationID = stringField(projected, "conversationId")
		}
		messageID := stringField(projected, "messageId")
		if pointerString(event.TargetType) == "message" && pointerString(event.TargetID) != "" {
			messageID = pointerString(event.TargetID)
			projected["messageId"] = messageID
		}
		if messageID != "" && conversationID != "" {
			message, err := r.publicMessagePayload(ctx, event.SpaceID, actor, conversationID, messageID)
			if err != nil {
				return nil, err
			}
			if message != nil {
				if event.Type == "message.created" {
					message["creationSeq"] = event.Seq
				}
				projected["message"] = message
			}
		}
		if conversationID != "" {
			conversation, err := r.conversation(ctx, event.SpaceID, actor, conversationID)
			if err != nil {
				return nil, err
			}
			if conversation != nil {
				projected["conversation"] = conversation
			}
		}
	case "attachment.created", "attachment.available", "attachment.failed", "attachment.removed":
		delete(projected, "attachment")
		attachmentID := pointerString(event.TargetID)
		if attachmentID != "" {
			projected["attachmentId"] = attachmentID
			attachment, err := r.publicAttachmentPayload(ctx, event.SpaceID, actor, attachmentID)
			if err != nil {
				return nil, err
			}
			if attachment != nil {
				projected["attachment"] = attachment
			}
		}
	}
	return projected, nil
}

func (r *PGRepository) publicMemberPayload(ctx context.Context, spaceID string, actor *auth.Actor, userID string) (map[string]any, error) {
	if actor == nil {
		return nil, nil
	}
	var id, githubLogin, displayName, kind, role string
	var nickname, remark, avatarURL, recallReason *string
	var discoverable bool
	var joinedAt time.Time
	err := r.pool.QueryRow(ctx, `
		SELECT u.id, u.github_login, u.display_name, u.nickname, ur.remark,
			u.avatar_url, u.search_discoverable, u.recall_reason, u.kind,
			sm.role, sm.joined_at
		FROM users u
		INNER JOIN space_members sm ON sm.user_id = u.id
		LEFT JOIN user_remarks ur ON ur.owner_user_id = $3 AND ur.target_user_id = u.id
		WHERE u.id = $1 AND sm.space_id = $2 AND sm.removed_at IS NULL
	`, userID, spaceID, actor.ID).Scan(&id, &githubLogin, &displayName, &nickname, &remark, &avatarURL,
		&discoverable, &recallReason, &kind, &role, &joinedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, internalError("project workspace member event", err)
	}
	if id == "usr_system_beacon" {
		displayName, kind, avatarURL = "信标", "bot", stringPointer("/assets/beacon-avatar.png")
	} else if id == "usr_system_echo" {
		displayName, kind, avatarURL = "回声", "bot", stringPointer("/assets/echo-avatar.svg")
	}
	projectedRole := role
	if projectedRole == "" {
		projectedRole = "member"
	} else if actor == nil || (actor.Role != "owner" && actor.Role != "admin") {
		if !(actor != nil && actor.ID == id && projectedRole == "auditor") {
			projectedRole = "member"
		}
	} else if projectedRole == "owner" && actor.Role != "owner" {
		projectedRole = "admin"
	} else if projectedRole == "auditor" && actor.Role != "owner" && actor.ID != id {
		projectedRole = "member"
	}
	if kind == "human" {
		if actor.ID != id && remark != nil && strings.TrimSpace(*remark) != "" {
			displayName = strings.TrimSpace(*remark)
		} else if nickname != nil && strings.TrimSpace(*nickname) != "" {
			displayName = strings.TrimSpace(*nickname)
		} else if strings.TrimSpace(githubLogin) != "" {
			displayName = strings.TrimSpace(githubLogin)
		} else {
			displayName = "成员"
		}
	}
	result := map[string]any{
		"id":           id,
		"displayName":  displayName,
		"kind":         kind,
		"role":         projectedRole,
		"roleLabel":    roleLabel(projectedRole),
		"joinedAt":     formatTimestamp(joinedAt),
		"capabilities": memberCapabilities(actor, id, kind, role),
	}
	if id == "usr_system_beacon" {
		result["description"] = "文件传输助手"
	} else if id == "usr_system_echo" {
		result["description"] = "需求与反馈助手"
	}
	if kind == "human" {
		result["githubLogin"] = githubLogin
		if nickname == nil {
			result["nickname"] = nil
		} else {
			result["nickname"] = *nickname
		}
		if actor.ID != id && remark != nil && strings.TrimSpace(*remark) != "" {
			result["remark"] = strings.TrimSpace(*remark)
		}
		if safeAvatar := safeWorkspaceAvatarURL(optionalString(avatarURL)); safeAvatar != "" {
			result["avatarUrl"] = safeAvatar
		}
		if actor.ID == id {
			result["searchDiscoverable"] = discoverable
			if recallReason != nil && strings.TrimSpace(*recallReason) != "" {
				result["recallReason"] = strings.TrimSpace(*recallReason)
			} else {
				result["recallReason"] = "内容有误"
			}
		}
	} else if safeAvatar := safeWorkspaceAvatarURL(optionalString(avatarURL)); safeAvatar != "" {
		result["avatarUrl"] = safeAvatar
	}
	return result, nil
}

func (r *PGRepository) publicConversationPayload(ctx context.Context, spaceID string, actor *auth.Actor, conversationID string) (map[string]any, error) {
	if actor == nil {
		return nil, nil
	}
	conversationReader := workspaceConversations.NewPGRepository(r.pool)
	record, err := conversationReader.GetVisibleConversationRecord(ctx, spaceID, actor.ID, conversationID)
	if err != nil {
		return nil, internalError("project workspace conversation event", err)
	}
	if record == nil {
		return nil, nil
	}
	id, typ, title := record.ID, record.Type, record.Title
	avatarEmoji := record.AvatarEmoji
	retentionCount := record.RetentionCount
	createdAt := record.CreatedAt
	messageCount := record.MessageCount
	var memberCount int64
	if err := r.pool.QueryRow(ctx, `SELECT COUNT(*) FROM conversation_members WHERE conversation_id = $1 AND removed_at IS NULL`, id).Scan(&memberCount); err != nil {
		return nil, internalError("project workspace conversation event", err)
	}
	notificationLevel := record.NotificationLevel
	if notificationLevel == "" {
		notificationLevel = "all"
	}
	result := map[string]any{
		"id":                   id,
		"spaceId":              spaceID,
		"type":                 typ,
		"title":                title,
		"displayTitle":         title,
		"retentionCount":       retentionCount,
		"retentionText":        "保留最近 " + formatInt(retentionCount) + " 条消息",
		"createdAt":            formatTimestamp(createdAt),
		"lastActivityAt":       formatTimestamp(record.LastActivityAt),
		"messageCount":         messageCount,
		"memberCount":          memberCount,
		"unreadCount":          record.UnreadCount,
		"mentionCount":         record.MentionCount,
		"firstUnreadMessageId": nil,
		"lastReadMessageId":    nil,
		"lastReadAt":           nil,
		"lastReadSeq":          nil,
		"notificationLevel":    notificationLevel,
		"members":              []any{},
		"otherMember":          nil,
		"latestMessages":       []any{},
	}
	if record.FirstUnreadMessageID != nil {
		result["firstUnreadMessageId"] = *record.FirstUnreadMessageID
	}
	if record.LastReadMessageID != nil {
		result["lastReadMessageId"] = *record.LastReadMessageID
	}
	if record.LastReadAt != nil {
		result["lastReadAt"] = formatTimestamp(*record.LastReadAt)
	}
	if record.LastReadSeq != nil {
		result["lastReadSeq"] = *record.LastReadSeq
	}
	if avatarEmoji == nil {
		result["avatarEmoji"] = nil
	} else {
		result["avatarEmoji"] = *avatarEmoji
	}
	rows, err := r.pool.Query(ctx, `
		SELECT user_id FROM conversation_members
		WHERE conversation_id = $1 AND removed_at IS NULL ORDER BY user_id
	`, id)
	if err != nil {
		return nil, internalError("project workspace conversation members", err)
	}
	defer rows.Close()
	memberIDs := make([]string, 0)
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			return nil, internalError("project workspace conversation members", err)
		}
		memberIDs = append(memberIDs, userID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, internalError("project workspace conversation members", err)
	}
	// Do not hold the pool connection for this result while hydrating each
	// member. The nested publicMemberPayload query needs its own connection;
	// retaining rows here can exhaust the pool when two replays run beside the
	// long-lived PGListener connection.
	members := make([]any, 0, len(memberIDs))
	for _, userID := range memberIDs {
		member, err := r.publicMemberPayload(ctx, spaceID, actor, userID)
		if err != nil {
			return nil, err
		}
		if member != nil {
			members = append(members, member)
		}
	}
	result["members"] = members
	if typ == "direct" {
		for _, value := range members {
			member, ok := value.(map[string]any)
			if !ok || stringField(member, "id") == actor.ID {
				continue
			}
			result["otherMember"] = member
			if displayName := stringField(member, "displayName"); displayName != "" {
				result["displayTitle"] = displayName
			}
			break
		}
	}
	latestMessages, err := r.publicConversationLatestMessages(ctx, spaceID, actor, id)
	if err != nil {
		return nil, err
	}
	result["latestMessages"] = latestMessages
	return result, nil
}

// publicConversationLatestMessages delegates the bounded latest-message read
// to the same conversation service projection used by HTTP. In particular,
// this keeps the viewer-specific attachment capabilities, reactions, hidden
// state, pins, and authorized emote-share covers identical to a conversation
// read instead of manufacturing a second event-only DTO. An empty slice is
// returned only when the current conversation has no visible messages.
func (r *PGRepository) publicConversationLatestMessages(ctx context.Context, spaceID string, actor *auth.Actor, conversationID string) ([]any, error) {
	if actor == nil {
		return []any{}, nil
	}
	conversationReader := workspaceConversations.NewPGRepository(r.pool)
	messageReader := workspaceMessages.NewPGRepository(r.pool)
	messageReader.SetBuiltinEmoteSource(r.builtinEmoteSource)
	conversationService := workspaceConversations.NewService(workspaceConversations.ServiceOptions{
		Repository:         conversationReader,
		SpaceID:            spaceID,
		MessageShareReader: messageReader,
	})
	conversation, err := conversationService.GetConversation(ctx, workspaceConversations.ConversationInput{
		ActorID:        actor.ID,
		ConversationID: conversationID,
	})
	if err != nil {
		return nil, internalError("project workspace conversation latest messages", err)
	}
	encoded, err := json.Marshal(conversation.LatestMessages)
	if err != nil {
		return nil, internalError("encode workspace conversation latest messages", err)
	}
	latestMessages := make([]any, 0, len(conversation.LatestMessages))
	if err := json.Unmarshal(encoded, &latestMessages); err != nil {
		return nil, internalError("decode workspace conversation latest messages", err)
	}
	return latestMessages, nil
}

func (r *PGRepository) publicMessagePayload(ctx context.Context, spaceID string, actor *auth.Actor, eventConversationID, messageID string) (map[string]any, error) {
	if actor == nil {
		return nil, nil
	}
	var id, conversationID, displayName, authorKind, kind, plainText string
	var authorID, clientMessageID, replyToMessageID *string
	var authorNickname, authorGithubLogin, authorAvatarURL, authorRemark *string
	var forwarded bool
	var contentJSON, threadRootID, threadTitle string
	var createdAt time.Time
	var editedAt, deletedAt, recalledAt *time.Time
	var recallReason *string
	err := r.pool.QueryRow(ctx, `
		SELECT m.id, m.conversation_id, m.author_id,
			COALESCE(ur.remark, u.nickname, CASE WHEN u.kind = 'bot' OR u.github_login LIKE '__duallane_%' THEN NULL ELSE NULLIF(u.github_login, '') END, u.display_name, ''),
			u.nickname, CASE WHEN u.kind = 'bot' OR u.github_login LIKE '__duallane_%' THEN NULL ELSE u.github_login END, u.avatar_url, ur.remark,
			m.author_kind, m.kind, m.client_message_id, m.content_json,
			m.plain_text, m.forwarded_from_json IS NOT NULL, m.reply_to_message_id, m.created_at, m.edited_at,
			m.deleted_at, m.recalled_at, m.recall_reason,
			COALESCE(m.thread_root_id, ''), COALESCE(m.thread_title, '')
		FROM messages m
		LEFT JOIN users u ON u.id = m.author_id
		LEFT JOIN user_remarks ur ON ur.owner_user_id = $3 AND ur.target_user_id = u.id
		WHERE m.id = $1 AND m.space_id = $2 AND m.conversation_id = $4 AND m.topic_id IS NULL AND m.deleted_at IS NULL
			AND (m.thread_root_id IS NULL OR m.also_send_to_channel = TRUE)
	`, messageID, spaceID, actor.ID, eventConversationID).Scan(&id, &conversationID, &authorID, &displayName,
		&authorNickname, &authorGithubLogin, &authorAvatarURL, &authorRemark, &authorKind, &kind,
		&clientMessageID, &contentJSON, &plainText, &forwarded, &replyToMessageID, &createdAt, &editedAt,
		&deletedAt, &recalledAt, &recallReason, &threadRootID, &threadTitle)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, internalError("project workspace message event", err)
	}
	if authorID != nil {
		switch *authorID {
		case "usr_system_beacon":
			displayName, authorKind, authorAvatarURL = "信标", "bot", stringPointer("/assets/beacon-avatar.png")
		case "usr_system_echo":
			displayName, authorKind, authorAvatarURL = "回声", "bot", stringPointer("/assets/echo-avatar.svg")
		}
	}
	var content any
	shareReader := workspaceMessages.NewPGRepository(r.pool)
	shareReader.SetBuiltinEmoteSource(r.builtinEmoteSource)
	sharesByMessage, err := shareReader.ListMessageEmoteCollectionShares(ctx, spaceID, actor.ID, []string{id})
	if err != nil {
		return nil, internalError("project workspace message shares", err)
	}
	projected, err := workspaceMessages.ProjectContent([]byte(contentJSON), plainText, sharesByMessage[id])
	if err != nil {
		// Invalid typed content must not fall back to raw JSON: a malformed
		// sibling block could otherwise forward forged share metadata.
		return nil, internalError("project workspace message content", err)
	}
	encoded, err := json.Marshal(projected)
	if err != nil {
		return nil, internalError("encode workspace message content", err)
	}
	if err := json.Unmarshal(encoded, &content); err != nil {
		return nil, internalError("decode workspace message projection", err)
	}
	result := map[string]any{
		"id":                  id,
		"conversationId":      conversationID,
		"authorId":            authorID,
		"authorName":          displayName,
		"authorKind":          authorKind,
		"kind":                kind,
		"clientMessageId":     clientMessageID,
		"content":             content,
		"plainText":           plainText,
		"replyToMessageId":    replyToMessageID,
		"createdAt":           formatTimestamp(createdAt),
		"editedAt":            workspaceMessages.FormatEditedAt(editedAt),
		"deletedAt":           formatTimePointer(deletedAt),
		"recalledAt":          formatTimePointer(recalledAt),
		"recallReason":        recallReason,
		"attachments":         []any{},
		"reactions":           []any{},
		"hiddenByCurrentUser": false,
	}
	if authorKind == "human" {
		result["authorNickname"] = optionalString(authorNickname)
		result["authorRemark"] = optionalString(authorRemark)
		result["authorGithubLogin"] = optionalString(authorGithubLogin)
	}
	result["authorAvatarUrl"] = safeWorkspaceAvatarURL(optionalString(authorAvatarURL))
	if recalledAt != nil {
		reason := optionalString(recallReason)
		if reason == "" {
			reason = "内容有误"
		}
		result["recallReason"] = reason
		result["plainText"] = displayName + "因" + reason + "撤回了一条消息"
		result["content"] = map[string]any{"format": "duallane.message+json;v=1", "plainText": "", "blocks": []any{}}
		return result, nil
	}

	if forwarded {
		result["forwarded"] = true
	}
	attachments, err := r.publicMessageAttachments(ctx, spaceID, actor, id)
	if err != nil {
		return nil, err
	}
	result["attachments"] = attachments
	reactions, err := r.publicMessageReactions(ctx, spaceID, actor, conversationID, id)
	if err != nil {
		return nil, err
	}
	result["reactions"] = reactions
	var hidden bool
	if err := r.pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM message_hidden_states
			WHERE user_id = $1 AND message_id = $2
		)
	`, actor.ID, id).Scan(&hidden); err != nil {
		return nil, internalError("project workspace message hidden state", err)
	}
	result["hiddenByCurrentUser"] = hidden
	if threadRootID != "" {
		result["threadRootId"] = threadRootID
	}
	if threadTitle != "" {
		result["threadTitle"] = threadTitle
	}
	if threadSummaries, threadErr := shareReader.ListMessageThreadSummaries(ctx, spaceID, actor.ID, []string{id}); threadErr == nil {
		if ts, hasThread := threadSummaries[id]; hasThread && ts.ReplyCount > 0 {
			result["threadReplyCount"] = ts.ReplyCount
			if ts.LastRepliedAt != "" {
				result["threadLastRepliedAt"] = ts.LastRepliedAt
			}
			previewItems := make([]any, 0, len(ts.RecentReplies))
			for _, pr := range ts.RecentReplies {
				previewItems = append(previewItems, map[string]any{
					"id":         pr.ID,
					"authorId":   pr.AuthorID,
					"authorName": pr.AuthorName,
					"plainText":  pr.PlainText,
					"createdAt":  pr.CreatedAt,
				})
			}
			result["threadPreviewReplies"] = previewItems
		}
	}

	var pinnedBy string
	var pinnedAt time.Time
	err = r.pool.QueryRow(ctx, `
		SELECT pinned_by_user_id, created_at
		FROM conversation_pinned_messages
		WHERE conversation_id = $1 AND message_id = $2
	`, conversationID, id).Scan(&pinnedBy, &pinnedAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, internalError("project workspace message pin", err)
	}
	if err == nil {
		canUnpin := actor.Role == "owner" || actor.Role == "admin" || (authorID != nil && *authorID == actor.ID)
		result["pin"] = map[string]any{
			"pinnedByUserId": pinnedBy,
			"pinnedAt":       formatTimestamp(pinnedAt),
			"canUnpin":       canUnpin,
		}
	}
	return result, nil
}

func (r *PGRepository) publicMessageAttachments(ctx context.Context, spaceID string, actor *auth.Actor, messageID string) ([]any, error) {
	reader := workspaceMessages.NewPGRepository(r.pool)
	links, err := reader.ListAttachments(ctx, spaceID, actor.ID, []string{messageID})
	if err != nil {
		return nil, internalError("project workspace message attachments", err)
	}
	items := make([]any, 0, len(links[messageID]))
	for _, link := range links[messageID] {
		attachment, err := r.publicAttachmentPayload(ctx, spaceID, actor, link.ID)
		if err != nil {
			return nil, err
		}
		if attachment != nil {
			items = append(items, attachment)
		}
	}
	return items, nil
}

func (r *PGRepository) publicMessageReactions(ctx context.Context, spaceID string, actor *auth.Actor, conversationID, messageID string) ([]any, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT mr.emote_key, mr.created_at, u.id,
			COALESCE(ur.remark, u.nickname, CASE WHEN u.kind = 'bot' OR u.github_login LIKE '__duallane_%' THEN NULL ELSE NULLIF(u.github_login, '') END, u.display_name, ''),
			CASE WHEN u.kind = 'bot' OR u.github_login LIKE '__duallane_%' THEN '' ELSE COALESCE(u.github_login, '') END, COALESCE(u.avatar_url, '')
		FROM message_reactions mr
		INNER JOIN messages m ON m.id = mr.message_id AND m.space_id = $1
		INNER JOIN users u ON u.id = mr.user_id
		LEFT JOIN user_remarks ur ON ur.owner_user_id = $2 AND ur.target_user_id = u.id
		WHERE mr.message_id = $3 AND m.conversation_id = $4 AND m.topic_id IS NULL
			AND m.deleted_at IS NULL AND m.recalled_at IS NULL
		ORDER BY mr.created_at ASC, u.display_name ASC, u.id ASC
	`, spaceID, actor.ID, messageID, conversationID)
	if err != nil {
		return nil, internalError("project workspace message reactions", err)
	}
	defer rows.Close()
	groups := make([]any, 0)
	indexes := make(map[string]int)
	for rows.Next() {
		var emoteKey, userID, displayName, githubLogin, avatarURL string
		var createdAt time.Time
		if err := rows.Scan(&emoteKey, &createdAt, &userID, &displayName, &githubLogin, &avatarURL); err != nil {
			return nil, internalError("project workspace message reactions", err)
		}
		index, exists := indexes[emoteKey]
		if !exists {
			index = len(groups)
			indexes[emoteKey] = index
			groups = append(groups, map[string]any{
				"emoteKey":             emoteKey,
				"count":                int64(0),
				"reactedByCurrentUser": false,
				"users":                []any{},
			})
		}
		group := groups[index].(map[string]any)
		group["count"] = group["count"].(int64) + 1
		if userID == actor.ID {
			group["reactedByCurrentUser"] = true
		}
		user := map[string]any{
			"id":          userID,
			"displayName": displayName,
			"createdAt":   formatTimestamp(createdAt),
		}
		if githubLogin != "" {
			user["githubLogin"] = githubLogin
		}
		if safeAvatar := safeWorkspaceAvatarURL(avatarURL); safeAvatar != "" {
			user["avatarUrl"] = safeAvatar
		}
		group["users"] = append(group["users"].([]any), user)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("project workspace message reactions", err)
	}
	return groups, nil
}

func (r *PGRepository) publicAttachmentPayload(ctx context.Context, spaceID string, actor *auth.Actor, attachmentID string) (map[string]any, error) {
	if actor == nil {
		return nil, nil
	}
	var id, fileName, mimeType, status, visibility, uploaderID, uploaderName string
	var conversationID *string
	var byteSize int64
	var createdAt time.Time
	var completedAt *time.Time
	err := r.pool.QueryRow(ctx, `
		SELECT a.id, a.file_name, a.mime_type, a.byte_size, a.status, a.visibility,
			a.uploader_id, COALESCE(ur.remark, u.nickname, CASE WHEN u.kind = 'bot' OR u.github_login LIKE '__duallane_%' THEN NULL ELSE NULLIF(u.github_login, '') END, u.display_name, ''),
			a.conversation_id, a.created_at, a.completed_at
		FROM attachments a
		INNER JOIN users u ON u.id = a.uploader_id
		LEFT JOIN user_remarks ur ON ur.owner_user_id = $3 AND ur.target_user_id = u.id
		WHERE a.id = $1 AND a.space_id = $2
	`, attachmentID, spaceID, actor.ID).Scan(&id, &fileName, &mimeType, &byteSize, &status, &visibility,
		&uploaderID, &uploaderName, &conversationID, &createdAt, &completedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, internalError("project workspace attachment event", err)
	}
	canRemove := status == "available" && (uploaderID == actor.ID || actor.Role == "owner" || actor.Role == "admin")
	return map[string]any{
		"id":             id,
		"fileName":       fileName,
		"mimeType":       mimeType,
		"byteSize":       byteSize,
		"status":         status,
		"visibility":     visibility,
		"uploaderId":     uploaderID,
		"uploaderName":   uploaderName,
		"conversationId": conversationID,
		"createdAt":      formatTimestamp(createdAt),
		"completedAt":    formatTimePointer(completedAt),
		"availableAt":    formatTimePointer(completedAt),
		"uploader":       map[string]any{"id": uploaderID, "displayName": uploaderName},
		"capabilities":   map[string]any{"canDownload": status == "available", "canRemove": canRemove},
	}, nil
}

func clonePayload(payload map[string]any) map[string]any {
	result := make(map[string]any, len(payload)+1)
	for key, value := range payload {
		result[key] = value
	}
	return result
}

func roleLabel(role string) string {
	switch role {
	case "owner":
		return "空间主人"
	case "admin":
		return "管理员"
	case "auditor":
		return "预留角色"
	default:
		return "成员"
	}
}

func memberCapabilities(actor *auth.Actor, memberID, kind, role string) map[string]any {
	canRead := role == "owner" || role == "admin" || role == "member"
	canManage := actor != nil && role != "" && memberID != "usr_system_beacon" && memberID != "usr_system_echo" && (actor.Role == "owner" || actor.Role == "admin")
	systemIdentity := memberID == "usr_system_beacon" || memberID == "usr_system_echo"
	return map[string]any{
		"canStartDirectConversation": actor != nil && actor.ID != memberID && (systemIdentity || (kind == "human" && role != "auditor")) && (actor.Role == "owner" || actor.Role == "admin" || actor.Role == "member"),
		"canJoinGroups":              kind == "human" && canRead,
		"canManage":                  canManage,
	}
}

func formatTimePointer(value *time.Time) *string {
	if value == nil {
		return nil
	}
	formatted := formatTimestamp(*value)
	return &formatted
}

func stringPointer(value string) *string {
	return &value
}

func formatInt(value int64) string {
	return strconv.FormatInt(value, 10)
}

func safeWorkspaceAvatarURL(value string) string {
	value = strings.TrimSpace(value)
	if value == "" || strings.Contains(value, "..") {
		return ""
	}
	if strings.HasPrefix(value, "/assets/") || strings.HasPrefix(value, "/api/workspace/avatars/") || strings.HasPrefix(value, "/api/v1/bots/") {
		return value
	}
	parsed, err := url.Parse(value)
	if err == nil && parsed.Scheme == "https" && parsed.Hostname() == "avatars.githubusercontent.com" {
		return value
	}
	return ""
}
