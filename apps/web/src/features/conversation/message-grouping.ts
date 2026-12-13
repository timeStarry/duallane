import type { V1Message } from "../../entities/workspace/store";
import type { WorkspaceConversationMessage } from "./contracts";
import { getMessageDayKey } from "./conversation-utils";

export type MessageGroupPosition = "single" | "start" | "middle" | "end";

type GroupableMessage = Pick<WorkspaceConversationMessage,
  "authorId" | "authorKind" | "self" | "hiddenByCurrentUser" | "recalledAt" | "replyTo" | "replyToMessageId" | "createdAt"
>;

function canContinueGroup(previous: GroupableMessage | undefined, message: GroupableMessage) {
  if (!previous || !message.authorId || message.authorId !== previous.authorId) return false;
  if ((message.authorKind ?? "human") !== (previous.authorKind ?? "human") || Boolean(message.self) !== Boolean(previous.self)) return false;
  if ([previous, message].some((entry) => entry.authorKind === "system" || entry.hiddenByCurrentUser || entry.recalledAt || entry.replyTo || entry.replyToMessageId)) return false;
  const previousTime = Date.parse(previous.createdAt ?? "");
  const messageTime = Date.parse(message.createdAt ?? "");
  return Number.isFinite(previousTime) && Number.isFinite(messageTime) &&
    messageTime >= previousTime && messageTime - previousTime <= 5 * 60 * 1000 &&
    getMessageDayKey(previous.createdAt) === getMessageDayKey(message.createdAt);
}

/** Derive adjacent edges without wrapping/remounting message rows. Source indices
 * include hidden messages, so hidden runs and unread dividers remain boundaries. */
export function getMessageGroupPositions(messages: readonly WorkspaceConversationMessage[], unreadIndex = -1): MessageGroupPosition[] {
  const continues = messages.map((message, index) => index !== unreadIndex && canContinueGroup(messages[index - 1], message));
  return continues.map((fromPrevious, index) => {
    const toNext = continues[index + 1] ?? false;
    return fromPrevious ? toNext ? "middle" : "end" : toNext ? "start" : "single";
  });
}

// Retain independent row keys and clocks. A hidden row, jump across missing
// history or an explicit quote must not inherit a different message's author.
export function timelineContinuations(
  rows: readonly Pick<V1Message,
    "id" | "senderId" | "kind" | "createdAt" | "hiddenByCurrentUser" | "recalledAt" | "replyToId" | "card" | "forwarded"
  >[],
  gaps: ReadonlyMap<string, string>,
  unreadId?: string,
) {
  const continued = new Map<string, "same-minute" | "new-minute">();
  // A long sequence of short posts can otherwise fill a phone with no author in sight.
  const maxRun = 6;
  let runSize = 0;
  let previous: GroupableMessage | undefined;
  for (const row of rows) {
    if (row.card || row.forwarded) {
      previous = undefined;
      continue;
    }
    const current: GroupableMessage = {
      authorId: row.senderId, authorKind: row.kind === "bot" || row.kind === "system" ? row.kind : "human",
      createdAt: row.createdAt, replyToMessageId: row.replyToId, hiddenByCurrentUser: row.hiddenByCurrentUser,
      recalledAt: row.recalledAt,
    };
    if (previous && runSize < maxRun && row.id !== unreadId && !gaps.has(row.id) && canContinueGroup(previous, current)) {
      const a = Date.parse(previous.createdAt ?? "");
      const b = Date.parse(row.createdAt);
      continued.set(row.id, Math.floor(a / 60_000) === Math.floor(b / 60_000) ? "same-minute" : "new-minute");
    }
    runSize = continued.has(row.id) ? runSize + 1 : 1;
    previous = current;
  }
  return continued;
}
