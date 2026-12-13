import type { V1Conversation, V1Message } from "./store";

export function isReadAnchor(message: V1Message): boolean {
  // Go filters main history at the query, so shared replies may omit the flag.
  return !message.hiddenByCurrentUser && !message.id.startsWith("opt_") && !message.topicId &&
    !(message.threadRootId && message.alsoSendToChannel === false);
}

export function unreadMessage(message: V1Message, currentUserId?: string): boolean {
  return isReadAnchor(message) && message.kind !== "system" &&
    message.senderId !== currentUserId && !message.recalledAt;
}

export type ConversationUnread = Pick<
  V1Conversation,
  "unreadCount" | "mentionCount" | "firstUnreadMessageId" | "lastReadMessageId" | "lastReadSeq"
>;

function countValue(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// Counts and anchors describe the same viewer snapshot. Never take a count
// from a snapshot whose marker has already been superseded locally.
export function unreadProjection(raw: Record<string, unknown> | undefined, previous?: ConversationUnread) {
  const seq = countValue(raw?.lastReadSeq);
  if (seq !== undefined && seq < (previous?.lastReadSeq ?? -1)) return undefined;
  return raw;
}

export function readConversationUnread(
  raw: Record<string, unknown> | undefined,
  previous?: ConversationUnread,
  fallback?: { unreadDelta?: number; mentionDelta?: number },
): ConversationUnread {
  const projection = unreadProjection(raw, previous);
  const unreadCount = countValue(projection?.unreadCount) ??
    Math.max(0, (previous?.unreadCount ?? 0) + (fallback?.unreadDelta ?? 0));
  const mentionCount = Math.min(unreadCount, countValue(projection?.mentionCount) ??
    Math.max(0, (previous?.mentionCount ?? 0) + (fallback?.mentionDelta ?? 0)));
  const first = projection?.firstUnreadMessageId;
  const last = projection?.lastReadMessageId;
  return {
    unreadCount,
    mentionCount,
    firstUnreadMessageId:
      unreadCount === 0
        ? null
        : typeof first === "string" || first === null
          ? first
          : previous?.firstUnreadMessageId,
    lastReadMessageId:
      typeof last === "string" || last === null ? last : previous?.lastReadMessageId,
    lastReadSeq: countValue(projection?.lastReadSeq) ?? previous?.lastReadSeq,
  };
}

export function remainingLiveIds(
  ids: readonly string[], messages: readonly V1Message[], previous: ConversationUnread | undefined, next: ConversationUnread,
) {
  if (!ids.length) return ids;
  if (!next.unreadCount) return [];
  const seq = next.lastReadSeq;
  if (seq === undefined || seq <= (previous?.lastReadSeq ?? -1)) return ids;
  const consumed = new Set(messages.filter((row) => (row.creationSeq ?? Infinity) <= seq).map((row) => row.id));
  return ids.filter((id) => !consumed.has(id));
}

interface ReturnUnreadBatch {
  ids: ReadonlySet<string>;
  firstId?: string;
  count: number;
  complete: boolean;
  cutoff: number;
}

export function resolveReturnUnread(
  snapshot: ConversationUnread & { lastMessageAt?: string },
  messages: readonly V1Message[],
  currentUserId: string | undefined,
  laterIncomingIds: ReadonlySet<string>,
  options: {
    batch?: ReturnUnreadBatch;
    recalls?: ReadonlyMap<string, string>;
    gaps?: ReadonlyMap<string, string>;
  } = {},
) {
  const previous = options.batch;
  let firstId = previous ? previous.firstId : snapshot.firstUnreadMessageId ?? undefined;
  const known = new Set(previous?.ids ?? (firstId ? [firstId] : []));
  const previousSize = known.size;
  // A compressed window is not a deletion. Only remove known members of this
  // visit on a confirmed recall/hide, including a recall before the first page.
  for (const id of known) if (options.recalls?.has(id)) known.delete(id);
  for (const message of messages) {
    if (message.hiddenByCurrentUser || message.recalledAt) known.delete(message.id);
  }
  const removed = previousSize - known.size;
  const count = Math.max(0, (previous?.count ?? snapshot.unreadCount) - removed);
  if (firstId && !known.has(firstId)) firstId = previous?.complete ? known.values().next().value : undefined;

  // With no read sequence, even a recalled row still bounds the older, read history.
  const lowerBoundId = firstId ?? snapshot.firstUnreadMessageId;
  const firstIndex = messages.findIndex((message) => message.id === lowerBoundId);
  const missingId = firstIndex < 0 ? firstId : undefined;
  const readIndex = messages.findIndex((message) => message.id === snapshot.lastReadMessageId);
  let cutoff = previous?.cutoff ?? Date.parse(snapshot.lastMessageAt ?? "");
  if (!previous && !Number.isFinite(cutoff)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (laterIncomingIds.has(messages[i].id)) continue;
      cutoff = Date.parse(messages[i].createdAt);
      break;
    }
  }
  const eligible = messages.filter((message, index) => {
    if (!unreadMessage(message, currentUserId) || options.recalls?.has(message.id)) return false;
    if (previous?.complete) return known.has(message.id);
    if (laterIncomingIds.has(message.id) ||
      (Number.isFinite(cutoff) && Date.parse(message.createdAt) > cutoff)) return false;
    if (firstIndex >= 0 && index < firstIndex) return false;
    if (snapshot.lastReadSeq !== undefined && message.creationSeq !== undefined) {
      return message.creationSeq > snapshot.lastReadSeq;
    }
    return firstIndex >= 0 || index > readIndex;
  });
  const limit = count - Number(!!missingId);
  const available = limit <= 0 ? [] : firstIndex >= 0 ? eligible.slice(0, limit) : eligible.slice(-limit);
  const targetId = available[0]?.id;
  const gap = options.gaps?.size && available.length > 1 && messages
    .slice(messages.indexOf(available[0]) + 1, messages.indexOf(available[available.length - 1]) + 1)
    .some((message) => options.gaps?.has(message.id));
  const exact = !missingId && available.length === count && !gap;
  // Once the batch is fully known, receipts and later arrivals cannot move
  // the boundary into older history or refill it with unrelated new rows.
  if (exact) known.clear();
  for (const row of available) known.add(row.id);
  return {
    targetId, missingId, count,
    availableCount: available.length,
    exact,
    batch: { ids: known, firstId: exact ? targetId : firstId, count, complete: exact || !!previous?.complete, cutoff },
  };
}
