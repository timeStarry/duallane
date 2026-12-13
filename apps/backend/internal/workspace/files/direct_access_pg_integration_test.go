//go:build postgres_integration

package files

import (
	"context"
	"strings"
	"testing"
)

func TestPGFilesRecheckDirectBotPolicyAfterReservation(t *testing.T) {
	ctx, pool, service, _ := newStorageLockFixture(t)
	seedFileAgentBot(t, ctx, pool)
	const member = "usr_file_member"
	if _, err := pool.Exec(ctx, `
		INSERT INTO conversations (id, space_id, type, title, direct_key, created_by, created_at)
		VALUES ('direct', 'spc_default', 'direct', 'File bot', 'file-bot-direct', 'usr_file_member', NOW());
		INSERT INTO conversation_members (conversation_id, user_id, joined_at)
		VALUES ('direct', 'usr_file_member', NOW()), ('direct', 'file-bot', NOW());
		INSERT INTO workspace_agent_bot_settings (bot_id, space_id, access_policy, created_at, updated_at)
		VALUES ('file-agent', 'spc_default',
			'{"version":2,"discovery":{"audience":"owner_only"},"direct":{"audience":"space_members"},"groups":{"audience":"owner_only","allowBotTriggers":false}}',
			NOW(), NOW());
		INSERT INTO attachments (id, space_id, uploader_id, conversation_id, visibility, status, file_name, mime_type, byte_size, created_at)
		VALUES ('peer', 'spc_default', 'file-bot', 'direct', 'conversation', 'available', 'peer.txt', 'text/plain', 6, NOW())
	`); err != nil {
		t.Fatal(err)
	}
	input := ReserveUploadInput{ActorID: member, FileName: "own.txt", ByteSize: 6, Visibility: "conversation", ConversationID: "direct"}
	reserved, err := service.ReserveUpload(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	upload, err := service.UploadContent(ctx, member, reserved.ID, strings.NewReader("sample"), authMeta())
	if err != nil || upload.Attachment == nil {
		t.Fatalf("upload before policy change: %v", err)
	}
	own := upload.Attachment.ID
	pending, err := service.ReserveUpload(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	download, err := service.ReserveDownload(ctx, ReserveDownloadInput{ActorID: member, AttachmentID: own})
	if err != nil || download.Status != "completed" {
		t.Fatalf("download before policy change: status=%s err=%v", download.Status, err)
	}
	assertList := func(scope string, want int) {
		t.Helper()
		items, err := service.ListFiles(ctx, ListFilesInput{ActorID: member, Options: FileListOptions{Scope: scope}})
		if err != nil || len(items) != want {
			t.Errorf("%s files: got %d, want %d, err=%v", scope, len(items), want, err)
		}
	}
	assertList("all", 2)
	if _, err := service.GetDownloadableAttachment(ctx, member, "peer", authMeta()); err != nil {
		t.Fatal(err)
	}
	// Revoke between reading the body and committing its logical attachment.
	_, err = service.CompleteUpload(ctx, CompleteUploadInput{
		ActorID: member, UploadID: pending.ID, Content: strings.NewReader("second"),
		FinalizeTransaction: func(ctx context.Context, fn func(Tx) error) error {
			if _, err := pool.Exec(ctx, `
				UPDATE workspace_agent_bot_settings SET access_policy = jsonb_set(access_policy, '{direct,audience}', '"owner_only"')
				WHERE bot_id = 'file-agent'
			`); err != nil {
				return err
			}
			return service.repo.WithTx(ctx, fn)
		},
	})
	if errorCode(err) != CodeUploadInvalid {
		t.Errorf("upload committed after policy changed during staging: %v", err)
	}
	for _, scope := range []string{"all", "mine", "conversation"} {
		assertList(scope, 0)
	}
	for _, id := range []string{own, "peer"} {
		if _, err := service.GetDownloadableAttachment(ctx, member, id, authMeta()); errorCode(err) != CodePermissionDenied {
			t.Errorf("metadata after revocation for %s: %v", id, err)
		}
		if _, err := service.ReserveDownload(ctx, ReserveDownloadInput{ActorID: member, AttachmentID: id}); errorCode(err) != CodePermissionDenied {
			t.Errorf("download after revocation for %s: %v", id, err)
		}
	}
	if opened, err := service.OpenDownload(ctx, CompletedDownloadInput{ActorID: member, AttachmentID: own, TransferID: download.ID, MaxBytes: 6}); errorCode(err) != CodeDownloadInvalid {
		if opened.Body != nil {
			_ = opened.Body.Close()
		}
		t.Errorf("old download grant after revocation: %v", err)
	}
	if _, err := service.ReserveUpload(ctx, input); errorCode(err) != "conversation.not_found" {
		t.Errorf("new upload after revocation: %v", err)
	}
	for _, id := range []string{reserved.ID, pending.ID} {
		if _, err := service.GetUploadStatus(ctx, UploadStatusInput{ActorID: member, UploadID: id}); errorCode(err) != CodeUploadInvalid {
			t.Errorf("upload status after revocation for %s: %v", id, err)
		}
	}
	content := strings.NewReader("sample")
	part := partInput(pending.ID, "sample")
	part.ActorID, part.Content = member, content
	if _, err := service.UploadPart(ctx, part); errorCode(err) != CodeUploadInvalid || content.Len() != 6 {
		t.Errorf("part after revocation: bytes read=%d err=%v", 6-content.Len(), err)
	}
	if _, err := service.UploadContent(ctx, member, pending.ID, content, authMeta()); errorCode(err) != CodeUploadInvalid || content.Len() != 6 {
		t.Errorf("completion after revocation: bytes read=%d err=%v", 6-content.Len(), err)
	}
	if _, err := service.RemoveAttachment(ctx, RemoveAttachmentInput{ActorID: member, AttachmentID: own}); errorCode(err) != CodePermissionDenied {
		t.Errorf("removal after revocation: %v", err)
	}
	if result, err := service.FailUpload(ctx, FailUploadInput{ActorID: member, UploadID: pending.ID}); err != nil || result.Status != "failed" || result.Attachment != nil {
		t.Errorf("cancel revoked upload: status=%s disclosed=%t err=%v", result.Status, result.Attachment != nil, err)
	}
	if quota, err := service.GetQuota(ctx, member); err != nil || quota.UsedToday != 12 {
		t.Errorf("expected one upload and one download, used=%d err=%v", quota.UsedToday, err)
	}
	var downloads, uploads, removals int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FILTER (WHERE action='file.download'), count(*) FILTER (WHERE action='file.upload'),
			count(*) FILTER (WHERE action='file.remove')
		FROM audit_logs WHERE actor_user_id=$1 AND result='rejected'
			AND reason NOT LIKE '%own.txt%' AND reason NOT LIKE '%peer.txt%'
	`, member).Scan(&downloads, &uploads, &removals); err != nil || downloads != 4 || uploads != 4 || removals != 1 {
		t.Errorf("rejection audits: downloads=%d uploads=%d removals=%d err=%v", downloads, uploads, removals, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE space_members SET role='admin' WHERE user_id=$1`, member); err != nil {
		t.Fatal(err)
	}
	if _, err := service.GetDownloadableAttachment(ctx, member, "peer", authMeta()); errorCode(err) != CodePermissionDenied {
		t.Errorf("admin bypassed direct policy: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE workspace_agent_bots SET owner_user_id=$1 WHERE id='file-agent'`, member); err != nil {
		t.Fatal(err)
	}
	assertList("all", 2)
	if _, err := pool.Exec(ctx, `UPDATE workspace_agent_bot_settings SET allow_direct=0 WHERE bot_id='file-agent'`); err != nil {
		t.Fatal(err)
	}
	assertList("all", 0)
	if _, err := service.GetDownloadableAttachment(ctx, member, own, authMeta()); errorCode(err) != CodePermissionDenied {
		t.Errorf("bot owner bypassed disabled direct access: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE workspace_agent_bot_settings SET access_policy=NULL WHERE bot_id='file-agent'`); err != nil {
		t.Fatal(err)
	}
	assertList("all", 2)
	if item, err := service.GetDownloadableAttachment(ctx, member, "peer", authMeta()); err != nil || item.Capabilities.CanRemove {
		t.Errorf("legacy direct access: canRemove=%t err=%v", item.Capabilities.CanRemove, err)
	}
}

func TestPGFilesKeepGroupUploadOwnershipSeparateFromPrivateStaging(t *testing.T) {
	ctx, pool, service, _ := newStorageLockFixture(t)
	if _, err := pool.Exec(ctx, `
		INSERT INTO conversations (id, space_id, type, title, created_at)
		VALUES ('group', 'spc_default', 'group', 'Files', NOW());
		INSERT INTO conversation_members (conversation_id, user_id, joined_at, removed_at)
		VALUES ('group', 'usr_file_member', NOW(), NOW()), ('group', 'usr_file_owner', NOW(), NOW());
		INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, thread_root_id, created_at)
		VALUES ('root', 'spc_default', 'group', 'usr_file_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', 'Root', NULL, NOW()),
			('reply', 'spc_default', 'group', 'usr_file_member', 'human', 'user', 'duallane.message+json;v=1', '{}', 'Reply', 'root', NOW());
		INSERT INTO attachments (id, space_id, uploader_id, conversation_id, visibility, status, file_name, mime_type, byte_size, created_at)
		VALUES ('own', 'spc_default', 'usr_file_member', 'group', 'conversation', 'available', 'own.txt', 'text/plain', 1, NOW()),
			('peer', 'spc_default', 'usr_file_owner', 'group', 'conversation', 'available', 'peer.txt', 'text/plain', 1, NOW()),
			('staged', 'spc_default', 'usr_file_member', NULL, 'private_staging', 'available', 'stage.txt', 'text/plain', 1, NOW());
		INSERT INTO message_attachments (message_id, attachment_id) VALUES ('reply', 'own'), ('root', 'peer')
	`); err != nil {
		t.Fatal(err)
	}
	items, err := service.ListFiles(ctx, ListFilesInput{ActorID: "usr_file_member"})
	if err != nil || len(items) != 2 || items[0].ID != "staged" || items[1].ID != "own" {
		t.Fatalf("former member should see only staging and own thread upload: %+v, %v", items, err)
	}
	for _, tc := range []struct {
		actor, id string
		allowed   bool
	}{
		{"usr_file_member", "own", true},
		{"usr_file_member", "peer", false},
		{"usr_file_member", "staged", true},
		{"usr_file_owner", "own", true},
		{"usr_file_owner", "staged", false},
	} {
		item, err := service.GetDownloadableAttachment(ctx, tc.actor, tc.id, authMeta())
		if (tc.allowed && (err != nil || !item.Capabilities.CanRemove)) || (!tc.allowed && errorCode(err) != CodePermissionDenied) {
			t.Errorf("%s access to %s: canRemove=%t err=%v", tc.actor, tc.id, item.Capabilities.CanRemove, err)
		}
	}
}
