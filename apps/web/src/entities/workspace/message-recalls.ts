import type { SearchFileHit, SearchResponse, ThreadViewResponse } from "@/shared/lib/api-v1";
import type { V1Conversation, V1Message } from "./store";

// A recall can precede every page containing its row. Keep only identifiers and
// timestamps for this login. Neither history eviction nor a retry can undo it.
export type MessageRecalls = ReadonlyMap<string, string>;

interface RecallState {
  recalledMessageIds: MessageRecalls;
  messagesByConv: Record<string, V1Message[]>;
  threadsByRootId: Record<string, ThreadViewResponse>;
}

export function sourceRecalled(recalls: MessageRecalls, messageId?: string, rootId?: string) {
  return Boolean((messageId && recalls.has(messageId)) || (rootId && recalls.has(rootId)));
}

export function hiddenMediaSources(messages: readonly V1Message[]) {
  const removed = new Set<string>();
  for (const row of messages) {
    if (row.hiddenByCurrentUser || row.recalledAt || row.status === "sending" || row.status === "failed") {
      removed.add(row.id);
    }
  }
  return removed;
}

export function visibleFiles(items: SearchFileHit[], recalls: MessageRecalls) {
  if (!recalls.size) return items;
  const kept = items.filter((file) => !sourceRecalled(recalls, file.sourceMessageId, file.threadRootId));
  return kept.length === items.length ? items : kept;
}

export function visibleSearch(results: SearchResponse, recalls: MessageRecalls): SearchResponse {
  if (!recalls.size) return results;
  const messages = results.messages.filter((hit) => !sourceRecalled(recalls, hit.id, hit.threadRootId));
  const files = visibleFiles(results.files, recalls);
  return messages.length === results.messages.length && files === results.files ? results : { messages, files };
}

export function redactRecalled(message: V1Message, recalls: MessageRecalls): V1Message {
  const recalledAt = message.recalledAt || recalls.get(message.id);
  if (recalledAt) {
    return {
      ...message, recalledAt, plainText: "消息已撤回", blocks: [], reactions: {},
      attachments: undefined, replyToId: undefined, card: undefined, cardReferences: undefined,
      threadTitle: undefined, threadPreviewReplies: undefined, threadReplyCount: 0,
      threadLastRepliedAt: undefined,
    };
  }
  const previews = message.threadPreviewReplies;
  if (!recalls.size || !previews?.length) return message;
  const kept = previews.filter((reply) => !recalls.has(reply.id));
  if (kept.length === previews.length) return message;
  return {
    ...message, threadPreviewReplies: kept,
    threadReplyCount: Math.max(kept.length, (message.threadReplyCount ?? previews.length) - (previews.length - kept.length)),
    threadLastRepliedAt: kept.at(-1)?.createdAt,
  };
}

// Earlier bootstrap responses omit lastMessageId. A projection from a recall
// event may contain a newer visible row or a hidden tail, even in an unopened
// conversation. Never identify the preview by its text.
export function recallMatchesSummary(
  conversation: V1Conversation, messages: V1Message[], projection: Record<string, unknown>, messageId: string,
) {
  if (conversation.lastMessageId) return conversation.lastMessageId === messageId;
  if (projection.lastMessageId) return projection.lastMessageId === messageId;
  const rows = Array.isArray(projection.latestMessages) ? projection.latestMessages : messages;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (!row?.id || row.hiddenByCurrentUser || row.topicId ||
        (row.threadRootId && row.alsoSendToChannel === false)) continue;
    return row.id === messageId && !(Date.parse(row.createdAt) < Date.parse(conversation.lastMessageAt || ""));
  }
  return false;
}

export function projectRecall(
  state: RecallState, conversationId: string, messageId: string, at: string, rootId?: string,
): RecallState {
  if (state.recalledMessageIds.has(messageId)) {
    return {
      recalledMessageIds: state.recalledMessageIds, messagesByConv: state.messagesByConv,
      threadsByRootId: state.threadsByRootId,
    };
  }
  const recalledMessageIds = new Map(state.recalledMessageIds).set(messageId, at);
  let threadsByRootId = state.threadsByRootId;
  for (const [id, thread] of Object.entries(state.threadsByRootId)) {
    const replies = thread.replies.filter((reply) => reply.id !== messageId);
    if (id !== messageId && replies.length === thread.replies.length) continue;
    if (threadsByRootId === state.threadsByRootId) threadsByRootId = { ...threadsByRootId };
    if (id === messageId) delete threadsByRootId[id];
    else {
      rootId = id;
      threadsByRootId[id] = { ...thread, replies, replyCount: replies.length };
    }
  }
  let messagesByConv = state.messagesByConv;
  const conversations = conversationId ? [conversationId] : Object.keys(messagesByConv);
  for (const id of conversations) {
    const rows = state.messagesByConv[id];
    if (!rows?.length) continue;
    let changed = false;
    const next = rows.map((row) => {
      if (row.id === messageId || row.threadPreviewReplies?.some((item) => item.id === messageId)) {
        changed = true;
        return redactRecalled(row, recalledMessageIds);
      }
      if (row.id === rootId && row.threadReplyCount) {
        changed = true;
        return { ...row, threadReplyCount: Math.max(row.threadPreviewReplies?.length ?? 0, row.threadReplyCount - 1) };
      }
      return row;
    });
    if (changed) {
      if (messagesByConv === state.messagesByConv) messagesByConv = { ...messagesByConv };
      messagesByConv[id] = next;
    }
  }
  return { recalledMessageIds, messagesByConv, threadsByRootId };
}

export function protectSummary(
  incoming: V1Conversation, previous: V1Conversation | undefined, rows: V1Message[], recalls: MessageRecalls,
): V1Conversation {
  if (!recalls.size && !rows.some((row) => row.recalledAt)) return incoming;
  const id = incoming.lastMessageId || (previous?.lastMessageAt === incoming.lastMessageAt ? previous?.lastMessageId : undefined);
  const tail = id ? rows.find((row) => row.id === id) : rows.slice().reverse().find((row) => !row.hiddenByCurrentUser);
  if ((id && !recalls.has(id) && !tail?.recalledAt) || (!id && (!tail?.recalledAt ||
      (incoming.lastMessageAt && incoming.lastMessageAt !== tail.createdAt)))) return incoming;
  return {
    ...incoming, lastMessageId: id || tail?.id, lastMessageText: "消息已撤回",
    lastMessageSenderId: undefined, lastMessageSenderName: undefined,
  };
}
