# Workspace conversation continuity

## Scope

This work changes the Go Workspace service and its v1 adapters. The base
revision is `909efac`. P2P, the Workspace enablement flag, retention, upload
quotas, audit ownership and the database schema are unchanged. No background
writer, migration or new endpoint is required.

## Reproduction and behavior

- **First sign-in.** With one available PostgreSQL connection and no saved
  conversation, bootstrap held a read snapshot while waiting to acquire a
  second connection. Concurrent requests could also exhaust a larger pool.
  Bootstrap now releases the snapshot before creating the missing conversation.
  The creation transaction locks and checks the current space membership,
  reuses an active saved conversation and creates the owner membership once.
  A reserved key without an active membership cannot grant access.
- **Conversation previews.** `GET /api/v1/bootstrap` includes an optional
  `lastMessageId` on each conversation. The ID, preview text and timestamp
  come from the same visible timeline row. Hidden messages are skipped.
  A recalled preview keeps its ID and timestamp with a placeholder and no
  sender. Recalling an earlier message leaves the preview unchanged. An empty
  or fully hidden conversation omits the ID. Clients can compare this ID
  with `message.recalled` payloads before updating an unopened conversation.
- **Reconnect.** HTTP delta sync previously read stored event JSON directly.
  It now calls the same actor lookup, visibility checks, replay window and
  public projection as WebSocket catch-up. The limit applies to visible events.
  An expired or ahead-of-current cursor yields `resetRequired` with an empty
  array. Both `sinceSeq` and `afterSeq` remain accepted. Clients with
  `hasMore` must continue from the last returned event sequence before
  advancing to `currentSeq`.
- **Event content.** Old embedded member, conversation, message and attachment
  snapshots cannot substitute for a missing current record. Message and
  reaction references are resolved in the authorized conversation. Replays
  reuse the current conversation projection, including its recent messages,
  within a single request for one viewer. Each event still goes through the
  visibility check. The next request obtains a fresh projection.
- **Find the source.** Message search, global and conversation file search,
  the gallery, thread previews and thread detail exclude personal hides,
  deleted or recalled records and independent topic content. An inaccessible
  root cannot be used to enter a thread. A missing or personally hidden
  `around` anchor in an authorized conversation produces an empty window.
  Normal history and replay retain the existing
  `hiddenByCurrentUser` flag for recovery. Clients must honor it when showing
  timeline rows, quotes and cached previews.
- **Files.** File hits add optional `threadRootId` alongside
  `sourceMessageId`. Global search prefers the original visible reference.
  Conversation results use the most recent visible occurrence, one row per
  attachment. A hidden reference cannot become a standalone search result.
  An attachment with no message reference may remain available in global
  search. Forwarded file metadata requires access to the underlying object.
  Uploaders retain access to their own group uploads after leaving the group.
  A restricted direct-bot policy still applies. Staged uploads are excluded.
- **Forward and pin.** The destination and each source are checked on the
  server. An unavailable source fails the entire forwarding transaction.
  Pinning is limited to visible timeline messages, including replies also
  sent to the channel. Repeating a pin or unpin on an eligible message is
  idempotent. A forbidden destination or pin conversation returns HTTP 403
  with `v1.forbidden`. An unavailable source or pin target returns HTTP 404
  with `v1.not_found`.

## Verification

Use a disposable PostgreSQL database with `TEST_DATABASE_URL` supplied by
the local test environment. Run from `apps/backend`. The focused suite
covers six concurrent first sign-ins with pool capacities one and four,
visible-event pagination, cursor recovery, legacy HTTP aliases, private bot
conversations, thread source selection, per-viewer exclusions, forwarding
rollback, pin idempotency and file access after leaving the source group.

```bash
go test -count=1 -race -tags postgres_integration ./internal/v1 \
  ./internal/workspace/{botaccess,conversations,events,messages}
make integration-postgres
```

The initial integration run passed across 61 Go packages before the final
attachment filtering and replay reuse changes. The review then repeated
verification on a SHA-256 checked snapshot of the 18 affected Go files.
The five focused packages above passed with the race detector. The forwarding
regression checks both the retained uploader file and the excluded peer file
in the gallery, history window, recent messages and event body.
`go vet` and `staticcheck` passed with both integration and comparison build
tags for v1, bot access, conversations, events, messages, realtime and the
Workspace command.

The full suite then exposed a separate topic projection case. A participant
reading an image posted to a topic could lose the attachment because the
staging conversation was private. Topic reads now check active space, parent
group and topic membership together. The
[topic pipeline regression](../../../apps/backend/internal/workspace/messageblocks/topic_message_pipeline_integration_test.go)
covers the participant as well as a non-participant and a removed member.
The ordinary conversation query retains its separate scope. Conversation
summaries now include the optional `lastMessageId` from the same visible row
as the preview, so a recall can invalidate it without loading the chat.

The final SHA-256 comparison covered all 26 changed Go and module files.
Both `make verify` and `make integration-postgres` completed using the
candidate toolchain and a disposable PostgreSQL 17 database. No migration
or change to quota, audit destinations or production data was necessary.

## Optional performance comparison

The [comparison fixture](../../../apps/backend/internal/v1/continuity_benchmark_test.go)
requires the additional `im_benchmark` build tag and runs outside the default
CI suite. It uses a disposable schema and a pool with one connection.

```sh
GOMAXPROCS=2 go test -count=1 -tags 'postgres_integration im_benchmark' \
  ./internal/v1 -run '^TestPGConversationReadComparison$' -v
```

The same schema holds 3,000 messages and 300 attachments. The group contains
2,999 messages and 299 attachment links. The remaining message and attachment
belong to an owner-only bot conversation. The four newest linked group
messages cover a personal hide, a recall, a deletion and a separate topic.
The fixture runs `ANALYZE` before collecting timings.

- The gallery baseline uses the lateral lookup from `909efac`. Both versions
  open a read-only, repeatable-read transaction, check current membership,
  apply eligibility filters, sort, scan the same 30 rows and a lookahead row,
  and release the transaction. The revised query also verifies object access.
  The expected first and last source IDs are `m-2950` and `m-2650`.
- The replay comparison reads 60 message events in one group. Both paths run
  the same authorized event service and public projection. The baseline
  hydrates the conversation for every event. The revised path reuses the
  conversation projection for that replay. The former raw HTTP path is
  excluded because it lacked equivalent authorization.
- Each variant runs twice for warm-up and five times for measurement. The
  order alternates by trial. Equality checks run outside the timed interval
  and compare every returned field and row, including event payloads. There
  is no pass/fail latency threshold.

The 2026-12-12 run passed every equality check on Go 1.26.11 and PostgreSQL
17 in a shared WSL environment. Other test processes were active. These are
repository and service wall times on synthetic data, excluding HTTP transfer,
client rendering, fixture creation and result comparison.

| Read | Baseline median | Revised median | Baseline range | Revised range |
| --- | ---: | ---: | ---: | ---: |
| Gallery, 30 entries plus one lookahead | 800.96 ms | 150.17 ms | 539.08–1,185.20 ms | 31.69–362.37 ms |
| Replay, 60 events in one conversation | 16.552 s | 1.223 s | 14.219–22.622 s | 0.963–1.899 s |

## Go security gate

The subsequent vulnerability gate required a toolchain and module update.
The Go language minimum remains `1.26.0`. The measurements above predate
the security update.

- `go tool govulncheck ./...` on Go 1.26.11 with `x/net` v0.60.0 reported
  five reachable advisories. They were GO-2026-7052, GO-2026-7051,
  GO-2026-7049, GO-2026-7039 and GO-2026-7037.
- [Go 1.26.12](https://go.dev/doc/devel/release#go1.26.12) fixed the affected
  standard-library paths. A second scan with only the toolchain changed still
  reached [GO-2026-7051](https://pkg.go.dev/vuln/GO-2026-7051) through
  `golang.org/x/net/idna` during link normalization. Selecting `x/net`
  v0.64.0 also covers the module version listed in
  [GO-2026-7052](https://pkg.go.dev/vuln/GO-2026-7052).
- The dependency update used `go get golang.org/x/net@v0.64.0` followed by
  `go mod tidy`. The module graph also requires the selected revisions of
  `x/crypto`, `x/sys`, `x/text`, `x/tools`, `x/mod`, `x/sync` and `x/telemetry`.
  No other dependency versions changed.
- The downloaded Linux amd64 toolchain matched the
  [Go checksum database](https://sum.golang.org/lookup/golang.org/toolchain@v0.0.1-go1.26.12.linux-amd64).
  Both backend Dockerfiles and both candidate Compose defaults pin
  `golang:1.26.12-bookworm` to the same multi-platform OCI index,
  `sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff`.
  Docker Hub and the configured DaoCloud mirror returned matching manifest
  bytes by tag and by digest. The indexed Linux amd64 and arm64 entries
  both identify 1.26.12. The separate linux/amd64 image checks are below.
- With Go 1.26.12 and `x/net` v0.64.0, `go tool govulncheck ./...` exited
  successfully. It found no reachable vulnerable symbols. Six advisories
  remain in imported packages with no identified call path. Repeat the
  scan when dependencies or call sites change.

The intermediate toolchain check matched the SHA-256 hashes of the 22
backend files changed at that point. The final run covered 26 files. `go mod verify`, `go mod tidy -diff` and the tests for
`./internal/workspace/echo/requirements` and `./internal/v1` passed.
All nine checks for CI native dependencies, both privacy lanes and Docker
runtime assets passed in the working tree.

## Browser origins and gateway verification

A synthetic room was created successfully through Nginx on a non-default
loopback port. A browser entering that room then received HTTP 403 on
upgrade. The previous smoke used a client with no browser `Origin` and
did not expose this failure. The new same-origin assertion failed against
the old image with status 403 instead of 101.

Nginx's normalized `$host` omits the port. The Go WebSocket library compares
the request authority with the host and port in the browser's origin.
The three upgrade locations now use `$http_host` and leave `Origin` intact.
This keeps origin validation in Go. Rewriting the origin or trusting a
forwarding header could let another website supply an accepted origin.
No authorization, cookie, security header, log or plaintext forwarding
policy changes with this fix. HTTP routes retain their prior behavior.

[The candidate smoke](../../../scripts/backend/candidate-gateway-smoke.mjs)
ran with its explicit synthetic opt-in. For P2P, Workspace and bot gateway
the exact loopback authority upgraded with 101. The host without the
candidate port was denied with 403. All 16 checks passed, including the
unauthenticated Workspace policy close. The separate `go-full` read-only
smoke passed 24 checks including home, nine asset checks, health,
WebSockets, authentication and the three private entry points. The health
contract exposes the app version only. Image IDs and labels were inspected
separately.

Two isolated Chromium pages at 1280 × 800 and 390 × 844 also opened a room
through the built Nginx image and exchanged synthetic text. This was
repeated with both loopback IP and localhost. Each run loaded six distinct
script paths without script errors, external requests or horizontal page
overflow. The observer saw no invite fragment, key or test message in
outgoing HTTP requests or observed WebSocket traffic.

A separate same-origin check mounted the 30 verified WebView assets from
the ordinary Android debug APK read-only under the same Nginx image. Two
Chromium contexts used the Web client and the mobile browser transport.
Each hostname run delivered all 21 synthetic messages to both clients.
Both local searches returned two hits and navigated to the original row.
No external request, plaintext fixture, search term or invite fragment
was observed on the monitored HTTP and WebSocket paths. The initial
mock-document setup failed Chromium local-network checks. Serving both
applications over real HTTP kept the browser and Go checks enabled.
This check does not exercise Android's native WebSocket implementation.
The synthetic Compose project, preview proxy and project volumes were
removed after the checks.

### Local image evidence

A temporary verification repository recorded the input tree at
`9537909ef05856c368654ba72f8d6e6e0b10ea7c` over upstream
`909efac0dfbdb857375f268899f39f062e12479f`. The 98 changed build,
source, configuration and test paths were compared byte-for-byte by
SHA-256 in the Linux workspace. Documentation is outside this snapshot.
The Go images below use that snapshot. A second byte-for-byte comparison
covered the final 102 non-documentation paths, recorded locally at
`afe3d0a43536091d268141638837684e03726652`. This is the input for
the Web image below. Comparing both Git trees identified five Web files
and four test or test-runner files that differ. The Go sources, SQL,
Nginx configuration and Dockerfiles are identical. These temporary commits
exist only in isolated local verification repositories. Repeat the gates
on the reviewed merge commit before rollout.

Docker BuildKit via buildx 0.30.1 built linux/amd64 images with the
repository Dockerfiles and `DEBIAN_MIRROR=https://deb.debian.org`.
The Go 1.26.12 and Node 22.23.2 base images were resolved to the checked
platform manifests below after registry transfer failures. Local labels
referenced those exact contents. Debian and Nginx used the Dockerfile
pins. Runtime labels were checked against the local snapshot and the
existing 1.2.8 HTTP contract. Compose 2.40.3 was launched with no builds
or pulls, a separate network, two fresh project-owned volumes, loopback
only, temporary PostgreSQL credentials and all optional worker switches off.

| Input or image | Local immutable ID or platform digest |
| --- | --- |
| Go base | `sha256:e3f6547f673c938b5f12db74f18a76c619f4c424cdd2939a56fd8b49d18e169c` |
| Node base | `sha256:76789712cd1ae89a1225eac9077010d68987a423588042dac30446f502f1858c` |
| PostgreSQL 17 | `sha256:a77aa70e641402a21411b92b721c58d10f23b50ae5fdd2333efd22d166e1e5f7` |
| Web | `sha256:44e48d693fbb9d33bd7443ddb70eed3c25bb52d81dca5b5031aa7366e5217610` |
| P2P | `sha256:446fe67607ac2595e5e0866284ae756acafe35b32735ad6078519882fa0c5dcf` |
| Workspace, migration and worker | `sha256:286c93b2727a28b742e06eb453b79ccced0d0efbead9b578f599d9b1b53c396e` |
| Workspace build target, unchanged across the gateway and Web fixes | `sha256:da7c762ebea337d599f2d4d45e4b5e0f57c93ec454cdab737bee7d23fc5346d2` |

- The build-target media package ran as `65532:65532` with CGO enabled,
  libvips 8.14.1, read-only root, no external mounts, no network, dropped
  capabilities, no new privileges and a 2 GiB executable tmpfs for temporary
  files and the Go build cache. All 28 top-level tests and 64 subtests
  passed, including 28 frozen historical media cases. None were skipped.
- The migration exited zero and Web, P2P, Workspace, worker and database
  were healthy. Under `65532:65532`, all 38 SQL files, both catalogs and the
  schema compatibility file were readable and regular with mode `0644`.
  The migrations and assets directories were `0755`. The read-only
  release check reported a ready database snapshot with no durable blockers.
  It does not prove writer exclusion or object-provider status.
- The independent release-drain Docker suite passed both tests with those
  exact Workspace and PostgreSQL IDs. A prior run hit the 30-second
  PostgreSQL readiness deadline under load. The isolated rerun used the
  original timeout. The separate runtime-permissions suite ran with
  the Workspace image and the checked Go base as its shell helper.
  All 15 tests passed including the opt-in Docker probe. Both the default
  Compose configuration and the all-profile configuration validated.
- Web ran as `101:101`, traversed all 14 directories and read all 809 regular
  files under `/usr/share/nginx/html`. Modes were `0755` and `0644`
  respectively. The Nginx configuration was also readable at `0644`.

## Independent acceptance for 1.3.0

Reviewers reproduced stale reads after Bot direct-message access was revoked,
batch order changes after a reload, retention bypasses and an unreachable reply.
The following cases cover the repaired boundaries.

- Recheck file visibility for the current viewer, including already issued
  credentials and in-flight uploads. A cancelled Bot upload releases its
  reservation without creating an attachment. Denials use content-free audit
  records where required.
- Assign sorted random IDs to the submitted batch at one timestamp. Verify the
  same order in history, cursor traversal, read markers and bootstrap. Run
  retention after resolving all source messages and before publishing events.
- With a two-message limit, send a thread-only reply to the oldest root.
  Repeat with a reply timestamp preceding both retained messages. Before the
  fix both calls returned success. Both must now return
  `409 v1.thread_retention` without changing either message, the title, the
  row count or the event stream. Replies explicitly shared with the main
  conversation remain accessible there if only the root expires.
- Serialize concurrent forwards and replies with the conversation retention
  owner. Preserve pinned messages and independently scoped topics.

## Rollout and remaining risks

The optional file field allows older clients to keep reading results.
Ship the server before clients depend on thread-aware file navigation.
Watch bootstrap waits, reset frequency, replay duration, gallery query time
and failed source lookups. The comparison covers one data shape. Large
workspaces, many distinct conversations in a replay, network transfer and
client rendering need separate measurements. Reuse reduces database work
but the existing event contract can still repeat recent-message data in
the response. Offset pagination remains sensitive to concurrent inserts.

No data conversion is needed to roll back. A previous binary may reintroduce
the authorization and pool-exhaustion issues. Preserve the checks in any
rollback candidate and rerun the restricted-viewer cases before activation.
