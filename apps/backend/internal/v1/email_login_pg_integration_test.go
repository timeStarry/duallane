//go:build postgres_integration

package v1

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	platformmigrations "github.com/timestarry/duallane/apps/backend/internal/platform/migrations"
	platformpostgres "github.com/timestarry/duallane/apps/backend/internal/platform/postgres"
)

func TestPGEmailLoginUsesVerifiedGitHubAsDefault(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	schema := fmt.Sprintf("duallane_email_login_%d", time.Now().UnixNano())
	identifier := pgx.Identifier{schema}.Sanitize()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("CREATE SCHEMA " + identifier)
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanupCancel()
		_, _ = conn.Exec(cleanupCtx, "DROP SCHEMA IF EXISTS "+identifier+" CASCADE")
	})
	exec("SET search_path TO " + identifier)
	_, source, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	dir := filepath.Join(filepath.Dir(source), "../../../web/server/migrations")
	if _, err := (platformmigrations.Runner{Beginner: platformpostgres.NewMigrationBeginner(conn), Directory: dir}).Run(ctx); err != nil {
		t.Fatal(err)
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	now := time.Date(2026, 11, 19, 6, 0, 0, 0, time.UTC)
	exec(`INSERT INTO spaces (id, slug, name, created_at) VALUES ('email-space','email-space','Email login',$1), ('other-space','other-space','Other',$1)`, now)
	exec(`INSERT INTO users (id, github_id, github_login, display_name, email, github_login_email, kind, created_at) VALUES
		('github-user', '101', 'github-user', 'GitHub user', 'public@example.test', 'primary@example.test', 'human', $1),
		('bound-user', '102', 'bound-user', 'Bound user', NULL, 'bound-primary@example.test', 'human', $1),
		('legacy-user', '103', 'legacy-user', 'Legacy user', 'legacy@example.test', NULL, 'human', $1),
		('removed-user', '104', 'removed-user', 'Removed user', NULL, 'removed@example.test', 'human', $1),
		('dup-a', '105', 'dup-a', 'Duplicate A', NULL, 'duplicate@example.test', 'human', $1),
		('dup-b', '106', 'dup-b', 'Duplicate B', NULL, 'duplicate@example.test', 'human', $1),
		('other-user', '107', 'other-user', 'Other space user', NULL, 'primary@example.test', 'human', $1),
		('bot-user', NULL, 'bot-user', 'Bot user', NULL, 'bot@example.test', 'bot', $1)`, now)
	exec(`INSERT INTO space_members (space_id, user_id, role, joined_at, removed_at)
		SELECT CASE WHEN id = 'other-user' THEN 'other-space' ELSE 'email-space' END, id, 'member', $1::timestamptz,
			CASE WHEN id = 'removed-user' THEN $1::timestamptz ELSE NULL END FROM users`, now)
	exec(`INSERT INTO user_preferences (user_id,prefs_json,updated_at)
		VALUES ('bound-user','{"boundEmail":"explicit@example.test"}',$1)`, now)

	repo := NewPGRepository(pool, "email-space")
	assertOwner := func(address, want string) {
		t.Helper()
		got, err := repo.FindEmailLoginOwner(ctx, address)
		if err != nil || got != want {
			t.Fatalf("owner for %s = %q, err=%v, want %q", address, got, err, want)
		}
	}
	assertOwner("primary@example.test", "github-user")
	assertOwner("explicit@example.test", "bound-user")
	for _, address := range []string{"public@example.test", "legacy@example.test", "bound-primary@example.test", "removed@example.test", "duplicate@example.test", "bot@example.test"} {
		assertOwner(address, "")
	}

	mailer := &stubEmailSender{}
	service := NewService(repo).WithEmailSender(mailer)
	service.now = func() time.Time { return now }
	service.codeGen = func() (string, error) { return "654321", nil }
	address := "primary@example.test"
	previous, err := service.SendLoginEmailCode(ctx, "  PRIMARY@example.test  ")
	if err != nil || mailer.lastRecipient != address || mailer.lastPurpose != "login" {
		t.Fatalf("send code to verified default: recipient=%q, err=%v", mailer.lastRecipient, err)
	}
	if err := repo.BindAccountEmail(ctx, "bound-user", address, now); err != nil {
		t.Fatal(err)
	}
	assertOwner(address, "bound-user")
	if _, err := service.VerifyLoginEmail(ctx, address, previous.ChallengeID, "654321"); !errors.Is(err, ErrChallengeInvalid) {
		t.Fatalf("old code after explicit binding changes ownership: %v", err)
	}
	if err := repo.UnbindAccountEmail(ctx, "bound-user", now); err != nil {
		t.Fatal(err)
	}
	assertOwner(address, "github-user")
	assertOwner("bound-primary@example.test", "bound-user")

	now = now.Add(time.Minute)
	challenge, err := service.SendLoginEmailCode(ctx, address)
	if err != nil {
		t.Fatal(err)
	}
	user, err := service.VerifyLoginEmail(ctx, address, challenge.ChallengeID, "654321")
	if err != nil || user.ID != "github-user" {
		t.Fatalf("verify GitHub default: id=%q, err=%v", user.ID, err)
	}
	if _, err := service.VerifyLoginEmail(ctx, address, challenge.ChallengeID, "654321"); !errors.Is(err, ErrChallengeInvalid) {
		t.Fatalf("replay GitHub default code: %v", err)
	}

	now = now.Add(time.Minute)
	results := make(chan error, 2)
	for _, id := range []string{"echl_login_parallel_a", "echl_login_parallel_b"} {
		go func() {
			results <- repo.SaveEmailChallenge(ctx, id, "github-user", address, "fixture-hash", now, now.Add(10*time.Minute))
		}()
	}
	var reserved, limited int
	for range 2 {
		switch err := <-results; {
		case err == nil:
			reserved++
		case errors.Is(err, ErrRateLimited):
			limited++
		default:
			t.Fatal(err)
		}
	}
	if reserved != 1 || limited != 1 {
		t.Fatalf("concurrent login challenge reservations = %d success, %d limited", reserved, limited)
	}
}

// Disconnecting an account address must not let mail jobs follow that
// address to a new owner. An independent notification address is untouched.
func TestPGUnbindStopsOnlyMatchingCustomNotifications(t *testing.T) {
	ctx, conn, pool, now := newConversationFixture(t, 2)
	repo := NewPGRepository(pool, "default")
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := conn.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO messages (id, space_id, conversation_id, author_id, author_kind, kind, content_format, content_json, plain_text, created_at)
		VALUES ('m', 'default', 'conv_grp_1', 'usr_owner', 'human', 'user', 'duallane.message+json;v=1', '{}', 'sample', $1)`, now)
	for _, id := range []string{"usr_owner", "usr_member"} {
		if err := repo.BindAccountEmail(ctx, id, id+"@example.test", now); err != nil {
			t.Fatal(err)
		}
		exec(`INSERT INTO workspace_email_jobs (id, user_id, message_id, conversation_id, event_seq, status, available_at, next_attempt_at, created_at)
			VALUES ('job_' || $1, $1, 'm', 'conv_grp_1', 1, 'pending', $2, $2, $2)`, id, now)
		exec(`INSERT INTO workspace_email_digest_states (user_id, started_at, next_attempt_at, updated_at) VALUES ($1, $2, $2, $2)`, id, now)
	}
	exec(`UPDATE user_notification_preferences SET email='separate@example.test' WHERE user_id='usr_owner'`)

	for _, id := range []string{"usr_owner", "usr_member"} {
		if err := repo.UnbindAccountEmail(ctx, id, now.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		var detached, delivery, digest, audit bool
		if err := conn.QueryRow(ctx, `
			SELECT email IS NULL AND email_verified_at IS NULL AND enabled = 0,
				EXISTS(SELECT 1 FROM workspace_email_jobs WHERE user_id=$1 AND status='pending'),
				EXISTS(SELECT 1 FROM workspace_email_digest_states WHERE user_id=$1),
				EXISTS(SELECT 1 FROM audit_logs WHERE actor_user_id=$1 AND action='account.email_unbind' AND result='success')
			FROM user_notification_preferences WHERE user_id=$1`, id).Scan(&detached, &delivery, &digest, &audit); err != nil {
			t.Fatal(err)
		}
		match := id == "usr_member"
		if detached != match || delivery == match || digest == match || !audit {
			t.Errorf("matching=%t detached=%t pending=%t digest=%t audited=%t", match, detached, delivery, digest, audit)
		}
	}
}

func TestPGRebindDetachesOnlyThePreviousCustomReminder(t *testing.T) {
	for _, tc := range []struct {
		name, recipient, source, next string
		detach                        bool
	}{
		{"matching", "Old@example.test", "custom", "new@example.test", true},
		{"independent", "other@example.test", "custom", "new@example.test", false},
		{"same login", "old@example.test", "custom", "old@example.test", false},
		{"same login with independent recipient", "other@example.test", "custom", "old@example.test", false},
		{"GitHub recipient", "old@example.test", "github", "new@example.test", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, conn, pool, now := newConversationFixture(t, 2)
			repo := NewPGRepository(pool, "default")
			exec := func(sql string, args ...any) {
				t.Helper()
				if _, err := conn.Exec(ctx, sql, args...); err != nil {
					t.Fatal(err)
				}
			}
			initialRecipient := "old@example.test"
			if tc.name == "independent" {
				initialRecipient = tc.recipient
				exec(`INSERT INTO user_notification_preferences (user_id, email, email_source, email_verified_at, updated_at)
					VALUES ('usr_owner', $1, 'custom', $2, $2)`, tc.recipient, now)
			}
			if err := repo.BindAccountEmail(ctx, "usr_owner", "old@example.test", now); err != nil {
				t.Fatal(err)
			}
			var initial bool
			if err := conn.QueryRow(ctx, `
				SELECT email = $2 AND email_source = 'custom' AND email_verified_at = $1 AND enabled = 1
				FROM user_notification_preferences WHERE user_id = 'usr_owner'
			`, now, initialRecipient).Scan(&initial); err != nil || !initial {
				t.Fatalf("incorrect recipient after initial binding: %v", err)
			}
			exec(`UPDATE user_notification_preferences SET email = $1, email_source = $2 WHERE user_id = 'usr_owner'`, tc.recipient, tc.source)
			seedConversationMessages(t, ctx, conn, "conv_grp_1", []string{"pending", "sending", "sent"}, now)
			exec(`INSERT INTO workspace_email_jobs (id, user_id, message_id, conversation_id, event_seq, status, available_at, next_attempt_at, created_at, lease_until)
				SELECT 'job_' || id, 'usr_owner', id, conversation_id, 1, id, $1, $1, $1,
					CASE WHEN id = 'sending' THEN $1::timestamptz + interval '1 minute' END
				FROM messages`, now)
			exec(`INSERT INTO workspace_email_digest_states (user_id, started_at, next_attempt_at, updated_at) VALUES ('usr_owner', $1, $1, $1)`, now)
			changedAt := now.Add(time.Minute)
			if tc.detach {
				// Force a failure after the account and reminder updates.
				exec(`ALTER TABLE audit_logs ADD CONSTRAINT reject_test_bind CHECK (action <> 'account.email_bind') NOT VALID`)
				if err := repo.BindAccountEmail(ctx, "usr_owner", tc.next, changedAt); err == nil {
					t.Fatal("bind succeeded despite rejected audit")
				}
				var intact bool
				if err := conn.QueryRow(ctx, `
					SELECT up.prefs_json::jsonb->>'boundEmail' = 'old@example.test' AND np.email = $1 AND np.enabled = 1
						AND (SELECT count(*) FROM workspace_email_jobs WHERE status IN ('pending', 'sending')) = 2
						AND EXISTS(SELECT 1 FROM workspace_email_digest_states WHERE user_id = up.user_id)
					FROM user_preferences up JOIN user_notification_preferences np ON np.user_id = up.user_id
					WHERE up.user_id = 'usr_owner'
				`, tc.recipient).Scan(&intact); err != nil || !intact {
					t.Fatalf("failed audit left a partial rebind: %v", err)
				}
				exec(`ALTER TABLE audit_logs DROP CONSTRAINT reject_test_bind`)
			}
			if err := repo.BindAccountEmail(ctx, "usr_owner", tc.next, changedAt); err != nil {
				t.Fatal(err)
			}
			var login, detached, preserved, digest, audited bool
			var cancelled, pending, sent int
			if err := conn.QueryRow(ctx, `
				SELECT up.prefs_json::jsonb->>'boundEmail' = $1,
					email IS NULL AND email_verified_at IS NULL AND enabled = 0,
					coalesce(email = $2 AND email_source = $3 AND email_verified_at = $4 AND enabled = 1, false),
					EXISTS(SELECT 1 FROM workspace_email_digest_states WHERE user_id = up.user_id),
					EXISTS(SELECT 1 FROM audit_logs WHERE actor_user_id = up.user_id AND action = 'account.email_bind' AND created_at = $5),
					(SELECT count(*) FROM workspace_email_jobs WHERE status = 'cancelled' AND cancelled_at = $5 AND lease_until IS NULL),
					(SELECT count(*) FROM workspace_email_jobs WHERE status IN ('pending', 'sending')),
					(SELECT count(*) FROM workspace_email_jobs WHERE status = 'sent')
				FROM user_preferences up JOIN user_notification_preferences np ON np.user_id = up.user_id
				WHERE up.user_id = 'usr_owner'
			`, tc.next, tc.recipient, tc.source, now, changedAt).Scan(&login, &detached, &preserved, &digest, &audited, &cancelled, &pending, &sent); err != nil {
				t.Fatal(err)
			}
			if !login || !audited || detached != tc.detach || preserved == tc.detach || digest == tc.detach || sent != 1 ||
				(tc.detach && (cancelled != 2 || pending != 0)) || (!tc.detach && (cancelled != 0 || pending != 2)) {
				t.Fatalf("login=%t audited=%t detached=%t preserved=%t digest=%t cancelled=%d pending=%d sent=%d",
					login, audited, detached, preserved, digest, cancelled, pending, sent)
			}
		})
	}
}
