# Workspace Notification And Unread Design

## 1. Purpose

This document defines unread state, lightweight notifications, mentions, and
attention cues for Workspace.

External product name: **共享空间 / 空间**

Internal engineering name: `Workspace`

The first productized loop does not need mobile push notifications, but the IM
surface needs a stable model for unread badges, local notices, mention cues, and
future notification preferences.

## 2. Principles

- Attention cues should help users return to relevant conversations.
- Actor-only failures use local notices, not shared chat messages.
- Unread counts should not require users to understand event sequences.
- Notification settings should be quiet and conversation-specific.
- P0 reserves the data model and implements minimal read-marker plus
  conversation notification behavior.
- Push notifications are out of scope for P0.

## 3. Attention Types

| Type | Meaning | P0/P1 |
| --- | --- | --- |
| Local notice | Actor-only result, such as quota rejection | P0 |
| Pending/failure badge | Local unsent message or failed upload | P0 |
| Unread badge | Conversation has new messages | P1, optional P0 if simple |
| Mention badge | Current user was mentioned | P1 |
| Notification level | All/mentions/muted preference | P0 lightweight setting |
| Push notification | OS/browser notification | P2 |

Local notices are not persisted as shared messages. They can be kept in client
state and expire after a short time.

## 4. Local Notices

Use local notices for:

- Upload quota rejected.
- Download quota rejected.
- Upload failed.
- Message send failed.
- Invite copied.
- Invite creation failed.
- Reconnect in progress.
- Access changed for current user.

Do not create shared chat messages for:

- Transfer ledger reservation.
- Transfer rejection visible only to the actor.
- OAuth provider errors.
- Request IDs.
- Local browser download failure.

Notice placement:

- Shell footer or top inline bar for reconnect.
- Composer/file area for upload/send failures.
- Toast or inline success for copy actions.
- File row for download rejection where possible.

Copy:

- `今日传输额度不足，无法上传此文件。`
- `今日传输额度不足，无法下载此文件。`
- `消息发送失败，请重试。`
- `邀请链接已复制。`
- `正在重新连接...`

## 5. Unread Model

Recommended data fields:

| Field | Where | Purpose |
| --- | --- | --- |
| `last_read_message_id` | `conversation_members` | Last read message anchor. |
| `last_read_at` | `conversation_members` | Timestamp fallback. |
| `last_read_seq` | `conversation_members` | Optional event-based anchor. |
| `unread_count` | conversation list response | Display badge. |
| `mention_count` | conversation list response, P1 | Mention badge. |

Rules:

- Messages authored by the current user do not count as unread for that user.
- A conversation open and focused can mark messages read automatically after a
  short delay.
- If the window is inactive or conversation is not selected, new messages count
  as unread.
- The main conversation count includes other people's visible messages after
  the read anchor. System notices, personal hides, recalls, deleted messages,
  and replies confined to a topic or thread are excluded. A reply also sent to
  the main timeline follows the ordinary message rule.
- Actor-local transfer rejections never count as unread conversation messages.

P0 may keep unread counts lightweight, but the schema and endpoint should
already reserve last-read fields.

## 6. Mark Read Behavior

Current endpoint:

- `POST /api/v1/conversations/:conversationId/read`

Request:

```json
{
  "messageId": "msg_01"
}
```

Behavior:

- The backend checks membership and validates the anchor against the visible main
  timeline. It advances the read marker by message creation sequence. Records
  without a sequence use the existing timestamp and message ID order.
- History and new-message events provide `creationSeq` when available. A client
  at the end of a displayed page acknowledges the message with the highest
  displayed sequence. This includes messages that committed later with an older
  timestamp.
- The receipt carries `lastReadMessageId`, `readAt`, `lastReadSeq`,
  `unreadCount`, and `firstUnreadMessageId`. A repeated or older anchor returns
  the current marker. A bodyless request remains available for an explicit
  mark-all-read command and for older clients.
- The reader's realtime `conversation.read` projection carries the personal
  count and anchors. Other participants receive the existing receipt timestamp.
- History, conversation list, and background prefetch GETs leave the marker
  untouched. Normal read markers do not create an operation record.

Client behavior:

- After the latest page renders, submit the last displayed message ID when the
  current conversation is in the foreground and at its latest position.
- Coalesce pending mark-read calls and keep unread badges until confirmation.
- Entries via search or history retain the reading position. The new-message
  divider uses the entry snapshot's first unread ID and does not count newly
  loaded history as live arrivals.
- On reconnect, reconcile read state from conversation list response.

## 7. Conversation Row Badges

P0:

- Pending local message badge.
- Failed local message badge.
- Optional unread dot if easy from local events.

P1:

- Numeric unread badge.
- Mention badge.
- Muted indicator.

Badge rules:

- Keep badges compact.
- Do not show raw counts above a high cap; use `99+`.
- Mention badge should be visually distinct but not alarming.
- Muted conversations may still show unread count in a quieter style.

## 8. Mentions

A personal mention targets the stored member ID, including when several members
share a display name. A structured mention of one member named “所有人” remains a
personal mention. Group broadcasts accept the reserved all-members ID and the
bounded text forms `@all` and `@所有人`. Substrings in email addresses and longer
identifiers do not match. The server uses the original blocks before falling back
to the preview of a legacy message without blocks.

A forwarded message can still be unread. Its quoted member labels and broadcast
words do not raise the mention count, apply a new mention highlight or trigger a
mention-only notification or bot command. Re-editing a recalled forward as a new
draft keeps personal names literal. The sender must resolve broadcast-like words
before submitting a new message. An edit of an existing message must preserve the
recipient identities retained in the source. An edit never counts as a second
message.

## 9. Notification Preferences

Recommended levels:

| Level | User-facing label | Behavior |
| --- | --- | --- |
| `all` | 所有消息 | Count and future notify all new messages. |
| `mentions` | 仅提到我 | Count unread quietly, emphasize mentions. |
| `muted` | 免打扰 | No active notification, unread still tracked quietly. |

Scope:

- Conversation-level preference.
- Stored in `conversation_members.notification_level`.
- Global space default can be added later.

P0:

- Conversation details `设置` tab exposes notification level.
- The setting is personal to the current member and stored on
  `conversation_members.notification_level`.
- Updates emit an actor-local realtime event so another session for the same
  user can refresh without exposing the preference to other members.

Offline email reminders and Android notification permission are separate from
the conversation level. A failed preference read must offer a retry and must not
write defaults. During a save, keep the available choices in place and prevent
overlapping changes. Restore the confirmed value on failure. Removing or replacing
a bound login address disables and clears a matching custom reminder recipient
and cancels pending delivery and digest state in the same transaction. A different
custom address remains independent. This cannot recall mail already delivered.

## 10. Browser Push And OS Notifications

Browser push was outside the original P0. On Android the permission prompt is
requested from notification settings. Dismissing the prompt leaves the setting
off and does not open system settings.

Delivery requirements apply to each active channel.

- User opt-in is required.
- Respect conversation notification level.
- Do not include sensitive content if user chooses privacy mode.
- Never include internal request IDs or platform errors.
- Push payload should use `plainText` summary only when allowed.

## 11. Realtime Event Interaction

Events that may affect attention:

- `message.created`
- `conversation.member_added`
- `conversation.member_removed`
- `attachment.available`
- `attachment.failed`
- `transfer.rejected`
- `reaction.added`, P1/P2

Projection rules:

- `message.created` updates unread if conversation is not active.
- `message.created` reconciles pending local message if `clientMessageId`
  matches.
- `attachment.failed` creates local notice for uploader.
- `transfer.rejected` creates actor-local notice only.
- Group membership changes may create system rows or quiet notices depending on
  whether they are conversation-visible facts.

Do not expose raw event sequence numbers.

## 12. State And Error Copy

Unread/read failures:

- If mark-read fails, keep UI usable and retry later.
- Do not show an error toast for every read-marker failure.

Notification preference failures:

- `提醒设置保存失败，请重试。`

Local notice timeout:

- Success copy can disappear quickly.
- Failures should stay until user acts or changes context.

## 13. API Contract

P0 fields:

- `conversation_members.last_read_message_id`
- `conversation_members.last_read_seq`
- `conversation_members.notification_level`

P0 endpoints:

- `POST /api/workspace/conversations/:conversationId/read`
- `PATCH /api/workspace/conversations/:conversationId/notification`

The current bootstrap and realtime conversation summary include:

```json
{
  "id": "conv_01",
  "displayTitle": "Design Review",
  "unreadCount": 3,
  "firstUnreadMessageId": "msg_02",
  "lastReadMessageId": "msg_01",
  "mentionCount": 1,
  "notificationLevel": "all"
}
```

## 14. P0 / P1 / P2

P0:

- Local notices.
- Pending/failed local message or upload indicators.
- Data model for unread/read markers.
- Mark-read endpoint.
- Conversation notification levels.
- Event projection does not treat actor-local failures as shared unread content.

P1:

- Persisted unread counts.
- Mention picker and mention badges.

P2:

- Browser/OS push notifications.
- Multi-device read state.
- Notification privacy settings.
- Digest or summary notifications.

## 15. Acceptance Checklist

- Quota and transfer failures are local notices, not shared chat messages.
- Pending and failed local sends are visible and retryable.
- Unread state can be added without changing the event envelope.
- Current user's own messages do not count as unread.
- Mention blocks are server-validated and safe to render.
- Notification preferences are conversation-scoped when implemented.
- No notification surface exposes operation records, request IDs, OAuth details,
  transfer ledgers, IP addresses, or user agents.
