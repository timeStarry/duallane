# Web session continuity and browser storage

This development record covers the Web changes on `codex/im-conversation-continuity`,
based on `909efac0dfbd` and checked on 2026-12-12. The [design index](README.md)
and [experience specification](EXPERIENCE.md) remain the sources of product rules.
The checks below cover a local working tree. Release and production verification
are separate.

## Account changes and storage compatibility

Two accounts can belong to the same group. Earlier Web clients looked up drafts
by conversation ID alone and could display a previous user's cached conversation
before sign-in completed. The new client waits for the server to identify the
account and list its accessible conversations before restoring local state.

| Browser state | Upgrade and recovery behavior |
| --- | --- |
| IndexedDB `duallane-workspace-v1` | The old rows have no verified owner. The client leaves this database untouched and imports none of its drafts, reading positions or cursors. Matching a conversation ID cannot establish ownership. |
| IndexedDB `duallane-workspace-v2`, schema version 1 | Drafts and scroll positions use the pair of user ID and conversation ID. Sync cursors are keyed by user ID. A user index limits reads to one account. Clearing one user's draft preserves the other user's row. |
| Local storage `duallane:v1:shell-snapshot:v1` | A confirmed, matching user may resume the selected conversation if membership still permits it. The client removes the old snapshot and discards its message previews and member records. |
| Local storage `duallane:v1:last-conversation:v2` | Only the last user ID and selected conversation ID are recorded. Explicit sign-out clears this selection. A later verified login can recover that user's stored drafts. |

A confirmed session keeps its in-memory drafts and messages during a temporary
network outage. A cold start needs a server response before the application
displays Workspace content. If IndexedDB is unavailable or full, the composer
remains usable in memory. Refreshing the tab may lose changes in that case.
Preview data stays separate from account drafts.

Sign-out immediately removes Workspace content from the page, closes its realtime
connection and invalidates outstanding work. Stale account, edit, upload and
history responses cannot repopulate the next session. A server sign-out failure
opens a warning that refreshing may sign the user back in. Retry verifies the
browser's current account before sending another sign-out request. It stops if the
account changed or another session started. Dismissing the warning leaves the
server's session status unconfirmed.

Stored rows remain on the browser profile after sign-out. Account scoping protects
the application's restore path. A person with direct access to the browser profile
may still inspect local data. Browser storage needs no SQL migration. Earlier
clients cannot read v2 rows and may reopen unowned v1 data. Retain the ownership
checks when rolling back Web changes on shared devices.

## Shared browser sessions

Cookies are shared by tabs in a browser profile. Previously an older tab could
keep one member's draft after another tab signed in as a different member, then
submit the draft with the replacement cookie. Binding only the IndexedDB keys
left this delivery path open.

- A confirmed sign-in or successful sign-out announces a random revision through
  `BroadcastChannel` and local storage. The notification carries no account data,
  credentials, room IDs, message text or invitation keys. The receiving tab
  rechecks the server session before resuming authenticated requests. Opening a
  second tab as the same member leaves the original view and drafts intact.
- If the session has changed, the older tab retires its Workspace state and
  offers `重新确认账号`. A failed check after an explicit change suspends
  Workspace until the user can reconnect. An ordinary connection outage keeps
  the confirmed view. A restored page and a reconnecting socket check the
  account again. A stale response cannot expire a replacement session. A local
  `401` triggers no further cross-tab announcement.
- Web attaches the optional
  [expected-user precondition](../../WORKSPACE_API_CONTRACT.md#3-common-api-shape)
  to authenticated requests. Go rejects a changed identity before the message
  service or another write runs, even when browser notifications are delayed or
  unavailable. A stale logout cannot revoke a newer member's session. Public
  sign-in and private-room requests do not carry this field.
- The Workspace socket sends the optional `hello.expectedUserId` field. Go
  verifies it against the authenticated upgrade before replay. An identity
  rejection ends the local Workspace session without reconnecting. After four
  failed network retries with increasing delays, the tab waits for an online
  event or a return to the foreground before verifying the account again.
- Before removing conversations, a refresh compares the snapshot with the
  delivered cursor and checks for conversations opened during the request.
  An older response cannot erase a new chat, its draft or its unread count.
  The tab pauses delivery and requests a replacement snapshot. Leaving a
  group invalidates earlier requests. Recovery retries remain bounded and
  respect the active account and session.
- Roll out the Go identity check before relying on the Web guard. Older clients
  omit the field and keep the previous behavior. A server rollback removes
  protection during the interval before another tab observes a cookie change.
  No token format, database or session migration is required.

## Composer and attachments

- A reply can be saved with an empty message body. Editing a sent message keeps
  the regular draft, reply and pending attachments separate. Failure preserves
  the edit and the original message. Success clears only the submitted edit if
  its text is still current.
- A failed outgoing row keeps its original client message ID, mention targets,
  reply and attachment IDs for retry. A subsequent send or a realtime receipt
  can arrive first without replacing newer input. Pending uploads, unsent
  attachments and failed rows live in the current tab. Reloading does not resume
  their transfers.
- Uploads reserve quota before reading file bytes. Chunked uploads hash and
  transfer one slice at a time. A failed file leaves successful siblings attached
  to the original conversation. Converting pasted text to a file removes the
  original range only after a successful upload and preserves subsequent typing.
  Session changes stop further transfers. Server retention and quota rules still
  govern files already accepted.

## Private lane

Returning to the list preserves the current room, queued messages and draft.
The reading offset lives only in memory for this room instance. Retries,
receipts and incoming messages leave a reader in history. Sending a new
message or choosing “回到最新消息” resumes following. While following, the
last row stays in view when a narrow viewport reflows the conversation.
Leaving and rejoining with the same room ID must start with a fresh offset.

On compact screens the room header exposes local search while the primary
rail is hidden. The result count covers the entire room in memory and a batch
shows up to 30 hits, newest first. A new query starts at the first batch.
Loading more focuses the first newly visible hit. Cancel returns focus to
the invoking control. Search does not submit the draft or fall back to a
Workspace request.
Leaving or replacing an active room requires confirmation. Cancel returns focus
to the initiating control. Confirming clears the room's in-memory queue, draft and
temporary file references, closes the transport and revokes its object URLs.
Files already downloaded remain on the user's device. File reads, encrypted
frames and callbacks from the previous room cannot attach content to a new room.

Outgoing private messages and files use the guest label `直连访客`. Selecting a
built-in emoji in a private room does not update Workspace recents. Web keeps
the invitation key in the browser and adds it to the address only for the
visible room. The transport continues to use encrypted envelopes.

## Local acceptance evidence

| Check | Scope and outcome |
| --- | --- |
| [Session lifecycle](../../../apps/web/src/entities/workspace/session-lifecycle.test.ts), [upload boundaries](../../../apps/web/src/shared/lib/workspace-upload.test.ts) and [Web QA](../../../apps/web/src/app/v1-qa.test.tsx) | 60 Vitest cases passed across the three files. They cover account and room races, delayed snapshots, interrupted recovery, failed sends, typing expiry, quota rejection and upload cancellation. |
| [Browser session ownership](../../../apps/web/src/shared/lib/workspace-session.test.ts) | Nine Vitest cases passed. They cover authenticated and public requests, change signals, reconnect failures, late successful or unauthorized responses, interrupted uploads and restricted browser storage. |
| [Go actor precondition](../../../apps/backend/internal/workspace/httpapi/expected_user_test.go) | Both Workspace auth and HTTP API packages passed regular and race tests. The route test uses the Go router with a controlled credential store. It exercises legacy and matching callers, missing credentials, invalid or mismatched headers, Workspace messages, v1 edits and logout. |
| [WebSocket identity](../../../apps/backend/internal/workspace/realtime/expected_user_test.go) | Actual WebSocket handshakes with a controlled resolver covered old and matching hello frames, wrong accounts and malformed values. The Go race test verified rejection before event replay or presence registration. |
| [Composer lifecycle](../../../e2e/workspace-composer-lifecycle.spec.ts) | Ten Chromium tests passed using real IndexedDB and the Web UI with synthetic identities. They cover two tabs sharing a cookie, a write ahead of a change notification, a delayed 401, rejected WebSocket login, a recall carrying only the message ID while an earlier thread search response is in flight, an offline identity check during private chat, ownerless records, sign-out retry, edits, send retries, partial uploads and long pastes. |
| Additional local Chromium checks | Verified independent scroll positions and sync cursors for the same conversation under two accounts. At 1280 and 320 CSS pixels, private exit confirmation fit the viewport and cancel restored focus. At 320 pixels, replacing a room cleared queued content and leaving removed the URL fragment. Emoji insertion produced no API request or local storage change. |

The focused browser run used a local Vite production preview with controlled
HTTP and WebSocket responses. These results do not establish live Go integration,
native mobile behavior, real-device keyboard interaction, assistive technology
coverage or cross-browser compatibility. The Go-backed
[Workspace](../../../e2e/workspace-v1-acceptance.spec.ts) and
[private lane](../../../e2e/v1-p2p-acceptance.spec.ts) suites provide separate
integration checks.
