import { describe, expect, it } from "vitest";
import { parseBootstrapPayload, type V1Message } from "./store";
import { isReadAnchor, resolveReturnUnread, unreadMessage } from "./unread";

const row = (n: number, changes: Partial<V1Message> = {}): V1Message => ({
  id: "m" + n, conversationId: "c", senderId: "peer", senderName: "同事", plainText: String(n), reactions: {},
  creationSeq: n, createdAt: new Date(n * 1000).toISOString(), ...changes,
});
const snapshot = { unreadCount: 3, mentionCount: 0, firstUnreadMessageId: "m3", lastReadSeq: 2 };
const none = new Set<string>();

describe("return unread during a single visit", () => {
  it("recognizes legacy and explicitly shared replies, excluding topic-only and thread-only rows", () => {
    const raw = [
      { id: "topic", topicId: "t" },
      { id: "thread", threadRootId: "root", alsoSendToChannel: false },
      { id: "shared", threadRootId: "root", alsoSendToChannel: true },
      { id: "legacy", threadRootId: "root" },
      { id: "notice", kind: "system" }, { id: "own", authorId: "me" },
      { id: "hidden", hiddenByCurrentUser: true }, { id: "recalled", recalledAt: row(1).createdAt },
    ];
    const latestMessages = raw.map((m) => ({ authorId: "peer", createdAt: row(1).createdAt, ...m }));
    const messages = parseBootstrapPayload({ conversations: [{ id: "c", type: "group", latestMessages }] }).messagesByConv.c;
    expect(messages.filter((m) => unreadMessage(m, "me")).map((m) => m.id)).toEqual(["shared", "legacy"]);
    expect(messages.filter(isReadAnchor).map((m) => m.id)).not.toContain("thread");
    expect(messages.filter(isReadAnchor).map((m) => m.id)).not.toContain("topic");
  });

  it("reserves a missing first ID and distinguishes a gap inside the batch from earlier history", () => {
    const tail = resolveReturnUnread(snapshot, [row(4), row(5), row(6)], "me", new Set(["m6"]));
    expect(tail).toMatchObject({ missingId: "m3", targetId: "m4", exact: false, availableCount: 2 });
    const first = [row(1), row(2), row(3), row(4), row(5), row(6)];
    const gap = resolveReturnUnread(snapshot, first, "me", none, {
      batch: tail.batch, gaps: new Map([["m4", "m3"]]),
    });
    expect(gap).toMatchObject({ targetId: "m3", exact: false, availableCount: 3 });
    const joined = resolveReturnUnread(snapshot, first, "me", none, {
      batch: gap.batch, gaps: new Map([["m2", "m1"]]),
    });
    expect(joined).toMatchObject({ targetId: "m3", exact: true, availableCount: 3 });
  });

  it("does not replace the batch with later arrivals or older history after compression and a read receipt", () => {
    const initial = resolveReturnUnread(snapshot, [row(3), row(4), row(5)], "me", none);
    const late = row(6, { createdAt: row(4).createdAt });
    const smaller = resolveReturnUnread(snapshot, [row(5), late], "me", none, { batch: initial.batch });
    expect(smaller).toMatchObject({ missingId: "m3", targetId: "m5", count: 3, availableCount: 1 });
    const empty = resolveReturnUnread(snapshot, [], "me", none, { batch: smaller.batch });
    expect(empty).toMatchObject({ missingId: "m3", targetId: undefined, count: 3, availableCount: 0 });
    const restored = resolveReturnUnread(snapshot, [row(1), row(3), row(4), late, row(5)], "me", none, { batch: empty.batch });
    expect(restored).toMatchObject({ targetId: "m3", exact: true, count: 3, availableCount: 3 });
    expect([...restored.batch.ids]).toEqual(["m3", "m4", "m5"]);
  });

  it("retires a known recall before loading its row and never revives a hidden or recalled last item", () => {
    const tail = resolveReturnUnread(snapshot, [row(4), row(5)], "me", none);
    const recalls = new Map([["m3", row(7).createdAt]]);
    const moved = resolveReturnUnread(snapshot, [row(4), row(5)], "me", none, { batch: tail.batch, recalls });
    expect(moved).toMatchObject({ missingId: undefined, targetId: "m4", count: 2, exact: true });
    const cleared = resolveReturnUnread(snapshot, [row(3), row(4, { hiddenByCurrentUser: true }),
      row(5, { recalledAt: row(8).createdAt }), row(6)], "me", none, { batch: moved.batch, recalls });
    expect(cleared).toMatchObject({ targetId: undefined, missingId: undefined, count: 0 });
    const replay = resolveReturnUnread(snapshot, [row(3), row(4), row(5)], "me", none, { batch: cleared.batch });
    expect(replay).toMatchObject({ targetId: undefined, missingId: undefined, count: 0 });
  });

  it("keeps a recalled first row as a lower bound while a legacy snapshot still has a gap", () => {
    const legacy = { ...snapshot, lastReadSeq: undefined };
    const before = resolveReturnUnread(legacy, [row(1), row(2), row(3), row(5)], "me", none);
    const after = resolveReturnUnread(legacy, [row(1), row(2), row(3, { recalledAt: row(6).createdAt }), row(5)],
      "me", none, { batch: before.batch });
    expect(after).toMatchObject({ targetId: "m5", count: 2, availableCount: 1, exact: false });
  });
});
