package files

import (
	"context"
	"time"

	"github.com/timestarry/duallane/apps/backend/internal/workspace/auth"
)

type AttachmentListQuery struct {
	SpaceID        string
	ViewerID       string
	Scope          string
	ConversationID string
	UploaderID     string
	Query          string
	Limit          int
}

// ConversationAccess is only returned for an active space member who passes
// the conversation's current Bot policy. Ownership and moderation exceptions
// apply to conversation membership, never to that policy.
type ConversationAccess struct {
	Member          bool
	ParticipantOnly bool
}

// ReadRepository is the narrow persistence seam for file authorization,
// metadata, quota, transfer, and object-reference reads. Resource checks are
// repeated by the service inside mutation transactions.
type ReadRepository interface {
	LookupActor(ctx context.Context, spaceID, userID string) (*auth.Actor, error)
	GetAttachment(ctx context.Context, spaceID, attachmentID string) (*AttachmentRecord, error)
	ListAttachments(ctx context.Context, query AttachmentListQuery) ([]AttachmentRecord, error)
	GetTransfer(ctx context.Context, spaceID, userID, transferID string, direction TransferDirection) (*TransferRecord, error)
	ListUploadParts(ctx context.Context, uploadID string) ([]UploadPartRecord, error)
	GetUploadPart(ctx context.Context, uploadID string, partNumber int) (*UploadPartRecord, error)
	UsedTransferBytes(ctx context.Context, spaceID, userID string, since time.Time) (int64, error)
	ListStaleUploads(ctx context.Context, spaceID string, before time.Time) ([]StaleUploadRecord, error)
	ConversationAccess(ctx context.Context, spaceID, conversationID, userID string) (*ConversationAccess, error)
	StorageObject(ctx context.Context, objectID string) (*StorageObjectRecord, error)
	StorageObjectReferenceCount(ctx context.Context, objectID string) (int64, error)
}

type Repository interface {
	ReadRepository
	WithTx(ctx context.Context, fn func(Tx) error) error
}

// UploadMaintenanceRepository is the bounded read seam used by the optional
// worker. It is kept separate from Repository so compatibility fakes and
// non-PostgreSQL adapters are not forced to implement cleanup enumeration.
type UploadMaintenanceRepository interface {
	ListUploadMaintenancePage(ctx context.Context, spaceID string, before time.Time, after *UploadMaintenanceCursor, limit int, includeTerminal bool) (UploadMaintenancePage, error)
}

type StorageCleanup struct {
	Object       *StorageObjectRecord
	DeleteObject bool
	References   int64
}

type Tx interface {
	ReadRepository
	Lock(ctx context.Context, key string) error
	CreateTransfer(ctx context.Context, transfer TransferRecord) error
	CreateAttachment(ctx context.Context, attachment AttachmentRecord) error
	UpsertUploadPart(ctx context.Context, part UploadPartRecord) (bool, error)
	// DeleteUploadParts is used only after maintenance has re-read the
	// transfer under its upload lock and established that it is an expired
	// terminal upload. It must execute on the caller's transaction.
	DeleteUploadParts(ctx context.Context, uploadID string) error
	TouchUpload(ctx context.Context, uploadID string, at time.Time) error
	CompleteUpload(ctx context.Context, spaceID, userID, transferID, attachmentID string, completedAt time.Time) (bool, error)
	FailUpload(ctx context.Context, spaceID, userID, transferID, attachmentID, reason string, failedAt time.Time) (bool, error)
	ReleaseDownload(ctx context.Context, spaceID, userID, transferID string, releasedAt time.Time) (bool, error)
	EnsureStorageObjectAndBind(ctx context.Context, spaceID, attachmentID string, object StorageObjectRecord) (*StorageObjectRecord, bool, error)
	DetachAttachment(ctx context.Context, spaceID, attachmentID, actorID string, removedAt time.Time) (*StorageObjectRecord, bool, error)
	CleanupStorageObject(ctx context.Context, objectID string, fallback StorageObjectRecord, at time.Time) (StorageCleanup, error)
	WriteEvent(ctx context.Context, input EventInput) error
	WriteAudit(ctx context.Context, input AuditInput) error
}

var _ Repository = (*PGRepository)(nil)
var _ UploadMaintenanceRepository = (*PGRepository)(nil)
