import type { V1Message } from "./store";
import { withNewerEdit } from "./message-revisions";

export interface HistoryTarget {
  conversationId: string;
  messageId: string;
  state: "loading" | "located" | "failed";
}

export const EMPTY_GAPS: readonly string[] = [];

// Replay may deliver older rows after a live event. Keep the normal append path
// cheap, and put delayed messages back into timeline order before rendering.
export function insertReceivedMessage(messages: V1Message[], incoming: V1Message) {
  const time = Date.parse(incoming.createdAt);
  const index = messages.length;
  let at = index;
  while (at > 0) {
    const prior = messages[at - 1];
    const older = prior.creationSeq !== undefined && incoming.creationSeq !== undefined
      ? incoming.creationSeq < prior.creationSeq
      : !prior.id.startsWith("opt_") && time < Date.parse(prior.createdAt);
    if (!older) break;
    at--;
  }
  if (at === index) return [...messages, incoming];
  return [...messages.slice(0, at), incoming, ...messages.slice(at)];
}

function compareMessages(a: V1Message, b: V1Message) {
  const time = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// A message ID, timestamp or space-wide event sequence cannot prove two pages touch.
// Keep a boundary unless one of the fetched windows actually covered both rows.
function boundaries(
  previous: V1Message[], gaps: readonly string[], page: V1Message[], merged: V1Message[], after?: string,
) {
  const previousIds = new Set(previous.map((m) => m.id));
  const knownGaps = new Set(gaps);
  const pageIds = new Set(page.map((m) => m.id));
  if (after) pageIds.add(after);
  const result: string[] = [];
  for (let index = 1; index < merged.length; index++) {
    const left = merged[index - 1];
    const right = merged[index];
    if (left.status === "sending" || left.status === "failed" ||
        right.status === "sending" || right.status === "failed") continue;
    if (previousIds.has(left.id) && previousIds.has(right.id) && !knownGaps.has(left.id)) continue;
    if (pageIds.has(left.id) && pageIds.has(right.id)) continue;
    result.push(left.id);
  }
  return result;
}

export function addHistoryPage(
  previous: V1Message[], gaps: readonly string[], page: V1Message[], after?: string,
) {
  const byId = new Map(page.map((message) => [message.id, message]));
  for (const message of previous) {
    const incoming = byId.get(message.id);
    // Never undo a hide or recall that arrived while a page was in flight.
    if (message.hiddenByCurrentUser || (!incoming?.hiddenByCurrentUser && !incoming?.recalledAt)) {
      byId.set(message.id, withNewerEdit(message, incoming));
    }
  }
  const messages = [...byId.values()].sort(compareMessages);
  return { messages, gaps: boundaries(previous, gaps, page, messages, after) };
}

// Client IDs are unique per sender, not across members. Reconcile an optimistic
// row only when this exact sender's write is present in the server window.
export function withPendingRows(local: V1Message[], latest: V1Message[], baseline?: V1Message[]) {
  const ids = new Set(latest.map((message) => message.id));
  const sent = new Set(latest.filter((m) => m.clientMessageId)
    .map((m) => JSON.stringify([m.senderId, m.clientMessageId])));
  const known = baseline && new Set(baseline.map((m) => m.id));
  const newest = latest.at(-1);
  const boundary = newest && known ? local.findIndex((row) => row.id === newest.id) : -1;
  const tail = local.filter((row, index) => {
    if (ids.has(row.id) || (row.clientMessageId && sent.has(JSON.stringify([row.senderId, row.clientMessageId])))) return false;
    if (row.status === "sending" || row.status === "failed") return true;
    if (!known || known.has(row.id)) return false;
    // Prefer a shared row over client clocks when anchoring a live suffix.
    return boundary >= 0 ? index > boundary : !newest || compareMessages(row, newest) >= 0;
  });
  return tail.length ? [...latest, ...tail] : latest;
}

export function reconcileLatest(
  previous: V1Message[], gaps: readonly string[], latest: V1Message[], keepPosition: boolean,
) {
  if (!keepPosition || !latest.length || !previous.length) return { messages: latest, gaps: [] };
  const ids = new Set(latest.map((message) => message.id));
  const older = previous.filter((message) =>
    !ids.has(message.id) && compareMessages(message, latest[0]) < 0 &&
    message.status !== "sending" && message.status !== "failed");
  const messages = [...older, ...latest];
  return { messages, gaps: boundaries(previous, gaps, latest, messages) };
}

export function visibleHistoryGaps(messages: V1Message[], gaps: readonly string[]) {
  const before = new Map<string, string>();
  if (!gaps.length) return before;
  const after = new Set(gaps);
  let cursor: string | undefined;
  for (const message of messages) {
    if (cursor && !message.hiddenByCurrentUser) {
      before.set(message.id, cursor);
      cursor = undefined;
    }
    if (after.has(message.id)) cursor = message.id;
  }
  return before;
}

// A reconnect snapshot usually contains only the newest 20 rows. Its suffix
// may be separated from a still-open reading position by hundreds of messages.
export function reconcileSnapshot(
  previous: V1Message[], gaps: readonly string[], rows: V1Message[], baseline: V1Message[],
  mode: "bootstrap" | "latest" | "reading" = "bootstrap",
) {
  if (mode === "bootstrap" && !rows.length) return { messages: previous, gaps };
  const before = new Map(baseline.map((item) => [item.id, item]));
  const local = new Map(previous.map((item) => [item.id, item]));
  const projected = rows.map((row) => {
    const current = local.get(row.id);
    if (current?.hiddenByCurrentUser || (current?.recalledAt && !row.hiddenByCurrentUser)) return current;
    if (current && current !== before.get(row.id) && !row.hiddenByCurrentUser && !row.recalledAt) return withNewerEdit(current, row);
    return withNewerEdit(row, current);
  });
  return reconcileLatest(previous, gaps, withPendingRows(previous, projected, baseline), mode !== "latest");
}
