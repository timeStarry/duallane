import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEmoteStore } from "@/entities/emote/store";
import { apiV1 } from "@/shared/lib/api-v1";
import {
  computeGlobalAlertUnreadCount, parseBootstrapPayload, useWorkspaceStore, type V1Conversation,
} from "./store";

const state = useWorkspaceStore.getState;
const room: V1Conversation = {
  id: "a", kind: "group", title: "讨论", memberIds: ["me", "peer"], pinnedMessageIds: [],
  lastReadSeq: 23, lastReadMessageId: "m23", unreadCount: 0, mentionCount: 0, notificationLevel: "all",
};
const mention = { type: "mention", userId: "me", label: "同名" };
const other = { ...mention, userId: "other" };
const plain = { type: "text", text: "周六见。" };
const broadcast = { type: "text", text: "请确认 @所有人。" };

function message(seq: number, block: typeof plain | typeof mention = plain, changes: Record<string, unknown> = {}) {
  return {
    id: "m" + seq, conversationId: "a", creationSeq: seq, authorId: "peer",
    createdAt: new Date(seq * 1000).toISOString(), content: { blocks: [block] }, ...changes,
  };
}

function deliver(type: string, row: Record<string, unknown>, conversation?: Record<string, unknown>) {
  state().applyRealtimeEvent({ type, conversationId: "a", payload: { message: row, conversation } });
}

function update(projection: Record<string, unknown>) {
  state().applyRealtimeEvent({ type: "conversation.updated", payload: { conversation: { id: "a", ...projection } } });
}

function counters(unreadCount: number, mentionCount: number) {
  expect(state().conversations.a).toMatchObject({ unreadCount, mentionCount });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  useWorkspaceStore.setState({
    ...useWorkspaceStore.getInitialState(), currentUser: { id: "me", role: "member", displayName: "同名" },
    authStatus: "authenticated", activeConversationId: "a", connectionStatus: "connected",
    conversations: { a: room }, conversationOrder: ["a"],
    conversationEntry: { conversationId: "a", revision: 1, history: "ready", incomingAtEntry: [], unreadCount: 0, mentionCount: 0 },
  }, true);
  vi.spyOn(useEmoteStore.getState(), "showToast").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

describe("viewer unread projections", () => {
  it("counts forwards normally without notifying the viewer, including sparse edits", () => {
    deliver("message.created", message(24, mention, { forwarded: true }));
    deliver("message.created", message(25, broadcast, { forwarded: true }));
    counters(2, 0);
    expect(state().messagesByConv.a[0].forwarded).toBe(true);
    deliver("message.edited", message(24, broadcast, { editedAt: "2026-11-16T00:00:00.001Z" }));
    counters(2, 0);
    deliver("message.created", message(26, mention));
    deliver("message.created", message(27, broadcast));
    counters(4, 2);
  });

  it("normalizes bootstrap and authoritative updates, including an empty inbox", () => {
    const initial = parseBootstrapPayload({ conversations: [{ ...room, unreadCount: 1, mentionCount: 4 }] });
    expect(initial.conversations.a.mentionCount).toBe(1);
    update({ unreadCount: 3, mentionCount: 2 });
    counters(3, 2);
    update({ unreadCount: 1 });
    counters(1, 1);
  });

  it("retires both badges and the live marker when another device consumes the last mention", () => {
    deliver("message.created", message(24, mention));
    counters(1, 1);
    update({ unreadCount: 0, mentionCount: 0, lastReadSeq: 24, lastReadMessageId: "m24" });
    counters(0, 0);
    expect(state().liveIncomingIdsByConv.a).toEqual([]);
    update({ unreadCount: 4, mentionCount: 4, lastReadSeq: 20 });
    counters(0, 0);
  });

  it("does not restore badges from an earlier marker through a replayed message", () => {
    deliver("message.created", message(21, mention), { lastReadSeq: 20, unreadCount: 4, mentionCount: 4 });
    counters(0, 0);
    expect(state().conversations.a.lastReadSeq).toBe(23);
    expect(state().liveIncomingIdsByConv.a ?? []).toEqual([]);
  });

  it("accepts a current count once and never exceeds the count of unread messages", () => {
    deliver("message.created", message(24, mention), { unreadCount: 2, mentionCount: 1 });
    counters(2, 1);
    deliver("message.edited", message(24, other), { unreadCount: 2, mentionCount: 8 });
    counters(2, 2);
    deliver("message.edited", message(24, mention), { unreadCount: 2, mentionCount: 0 });
    counters(2, 0);
  });

  it("accepts the projected count of an edit outside the loaded timeline without inserting that row", () => {
    update({ unreadCount: 8, mentionCount: 0, lastMessageId: "m31" });
    deliver("message.edited", message(25, mention), { lastReadSeq: 23, unreadCount: 8, mentionCount: 1 });
    counters(8, 1);
    expect(state().messagesByConv.a ?? []).toEqual([]);
    expect(state().conversations.a.lastMessageId).toBe("m31");
  });

  it("uses the change in recipients only for known unread edits on legacy servers", () => {
    deliver("message.created", message(24, other));
    deliver("message.created", message(25));
    for (const block of [mention, mention, broadcast]) {
      deliver("message.edited", message(24, block), { unreadCount: 2 });
      counters(2, 1);
    }
    deliver("message.edited", message(24, other));
    counters(2, 0);
    deliver("message.edited", message(24, mention));
    deliver("message.recalled", message(24));
    deliver("message.recalled", message(24));
    counters(1, 0);
    expect(state().conversations.a.firstUnreadMessageId).toBe("m25");
  });

  it("uses the previous visible row when an edit hides its content and does not count an unseen hide", () => {
    deliver("message.created", message(24, mention));
    deliver("message.created", message(25));
    deliver("message.edited", message(24, plain, { hiddenByCurrentUser: true }));
    counters(1, 0);
    deliver("message.created", message(26, mention, { hiddenByCurrentUser: true }));
    counters(1, 0);
    expect(state().liveIncomingIdsByConv.a).toEqual(["m25"]);
  });

  it("preserves the direct lane on partial updates and skips broadcasts and edits behind the marker", () => {
    useWorkspaceStore.setState({ conversations: { a: { ...room, kind: "direct" } } });
    update({ title: "更新名称" });
    deliver("message.created", message(22));
    deliver("message.created", message(24, broadcast));
    deliver("message.edited", message(22, mention));
    counters(1, 0);
    expect(state().conversations.a.kind).toBe("direct");
    deliver("message.edited", message(24, mention));
    counters(1, 1);
  });

  it("respects the type of a direct chat first seen through a message", () => {
    useWorkspaceStore.setState({ conversations: {}, conversationOrder: [] });
    deliver("message.created", message(24, broadcast), { type: "direct" });
    deliver("message.created", message(25, broadcast));
    counters(2, 0);
    expect(state().conversations.a.kind).toBe("direct");
  });

  it("keeps the latest edit and recipient on an out-of-order legacy replay", () => {
    deliver("message.created", message(24));
    deliver("message.edited", message(24, mention, { editedAt: "2026-12-12T03:00:02Z" }));
    deliver("message.edited", message(24, other, { editedAt: "2026-12-12T03:00:01Z" }));
    counters(1, 1);
    expect(state().messagesByConv.a[0].blocks?.[0]).toMatchObject({ userId: "me" });
  });

  it("keeps a later live mention when the earlier HTTP read receipt arrives last", async () => {
    const read = deferred<Awaited<ReturnType<typeof apiV1.markConversationRead>>>();
    vi.spyOn(apiV1, "markConversationRead").mockReturnValueOnce(read.promise);
    deliver("message.created", message(99));
    const request = state().markVisibleConversationRead("a", "m99");
    deliver("message.created", message(100, mention), {
      lastReadSeq: 99, lastReadMessageId: "m99", unreadCount: 1, mentionCount: 1, firstUnreadMessageId: "m100",
    });
    read.resolve({ ok: true, lastReadSeq: 99, lastReadMessageId: "m99", unreadCount: 0, mentionCount: 0 });
    await request;
    counters(1, 1);
    expect(state().liveIncomingIdsByConv.a).toEqual(["m100"]);
    expect(state().conversations.a.firstUnreadMessageId).toBe("m100");
  });

  it("keeps a newer summary at the same sequence when the mentioned row is outside the loaded window", async () => {
    const read = deferred<Awaited<ReturnType<typeof apiV1.markConversationRead>>>();
    vi.spyOn(apiV1, "markConversationRead").mockReturnValueOnce(read.promise);
    deliver("message.created", message(99));
    const request = state().markVisibleConversationRead("a", "m99");
    update({ lastReadSeq: 99, unreadCount: 1, mentionCount: 1, firstUnreadMessageId: "unloaded" });
    read.resolve({ ok: true, lastReadSeq: 99, unreadCount: 0, mentionCount: 0 });
    await request;
    counters(1, 1);
    expect(state().conversations.a.firstUnreadMessageId).toBe("unloaded");
  });

  it("does not transfer a consumed mention to the plain message left behind by a legacy receipt", () => {
    deliver("message.created", message(24, mention));
    deliver("message.created", message(25));
    state().applyRealtimeEvent({ type: "conversation.read", conversationId: "a", payload: {
      userId: "me", lastReadSeq: 24, lastReadMessageId: "m24", unreadCount: 1,
    } });
    counters(1, 0);
  });

  it("keeps a current realtime projection authoritative even if the cached mention changed elsewhere", () => {
    deliver("message.created", message(24));
    deliver("message.created", message(25, mention));
    state().applyRealtimeEvent({ type: "conversation.read", conversationId: "a", payload: {
      userId: "me", lastReadSeq: 24, lastReadMessageId: "m24", unreadCount: 1, mentionCount: 0,
    } });
    counters(1, 0);
  });
});

describe("conversation notification settings", () => {
  function notify(userId: string, conversation: Record<string, unknown>, notificationLevel = "mentions") {
    state().applyRealtimeEvent({ type: "conversation.notification_updated", conversationId: "a",
      payload: { userId, notificationLevel, conversation } });
  }

  it("applies only the viewer's latest level to a known conversation and updates the global count", () => {
    deliver("message.created", message(24, mention));
    deliver("message.created", message(25));
    expect(computeGlobalAlertUnreadCount(state().conversations)).toBe(2);
    notify("peer", { id: "a", notificationLevel: "muted" });
    notify("me", { id: "removed", notificationLevel: "muted" });
    expect(state().conversations.a.notificationLevel).toBe("all");
    expect(state().conversations.removed).toBeUndefined();
    notify("me", { id: "a", notificationLevel: "muted" });
    expect(computeGlobalAlertUnreadCount(state().conversations)).toBe(0);
    notify("me", {});
    expect(computeGlobalAlertUnreadCount(state().conversations)).toBe(1);
    counters(2, 1);
  });

  it("does not let a failed local write undo a newer device event, including a matching selection", async () => {
    const pending = deferred<Awaited<ReturnType<typeof apiV1.updateConversationNotification>>>();
    vi.spyOn(apiV1, "updateConversationNotification").mockReturnValueOnce(pending.promise);
    const save = state().setConversationNotificationLevel("a", "muted");
    notify("me", { id: "a", notificationLevel: "muted" });
    pending.reject(new Error("offline"));
    await save;
    expect(state().conversations.a.notificationLevel).toBe("muted");
    expect(useEmoteStore.getState().showToast).not.toHaveBeenCalled();
  });

  it("does not roll back a newer choice when an earlier request fails", async () => {
    const earlier = deferred<Awaited<ReturnType<typeof apiV1.updateConversationNotification>>>();
    vi.spyOn(apiV1, "updateConversationNotification").mockReturnValueOnce(earlier.promise).mockResolvedValue({ level: "mentions" });
    const first = state().setConversationNotificationLevel("a", "muted");
    const second = state().setConversationNotificationLevel("a", "mentions");
    earlier.reject(new Error("offline"));
    await Promise.all([first, second]);
    expect(state().conversations.a.notificationLevel).toBe("mentions");
    expect(useEmoteStore.getState().showToast).not.toHaveBeenCalled();
  });

  it("keeps the latest choice visible across a first confirmation and reverts only the failed change", async () => {
    const firstWrite = deferred<Awaited<ReturnType<typeof apiV1.updateConversationNotification>>>();
    const save = vi.spyOn(apiV1, "updateConversationNotification").mockReturnValueOnce(firstWrite.promise)
      .mockRejectedValueOnce(new Error("offline"));
    const first = state().setConversationNotificationLevel("a", "muted");
    const second = state().setConversationNotificationLevel("a", "mentions");
    notify("me", { id: "a", notificationLevel: "muted" });
    expect(state().conversations.a.notificationLevel).toBe("mentions");
    expect(save).toHaveBeenCalledTimes(1);
    firstWrite.resolve({ level: "muted" });
    await Promise.all([first, second]);
    expect(save.mock.calls).toEqual([["a", "muted"], ["a", "mentions"]]);
    expect(state().conversations.a.notificationLevel).toBe("muted");
    expect(useEmoteStore.getState().showToast).toHaveBeenCalledTimes(1);
  });

  it("restores the last confirmed level when both choices fail", async () => {
    const earlier = deferred<Awaited<ReturnType<typeof apiV1.updateConversationNotification>>>();
    vi.spyOn(apiV1, "updateConversationNotification").mockReturnValueOnce(earlier.promise).mockRejectedValue(new Error("offline"));
    const first = state().setConversationNotificationLevel("a", "muted");
    const second = state().setConversationNotificationLevel("a", "mentions");
    earlier.reject(new Error("offline"));
    await Promise.all([first, second]);
    expect(state().conversations.a.notificationLevel).toBe("all");
    expect(useEmoteStore.getState().showToast).toHaveBeenCalledTimes(1);
  });

  it("does not flash the first confirmation when it arrives after the next request has begun", async () => {
    const firstWrite = deferred<Awaited<ReturnType<typeof apiV1.updateConversationNotification>>>();
    const nextWrite = deferred<Awaited<ReturnType<typeof apiV1.updateConversationNotification>>>();
    const api = vi.spyOn(apiV1, "updateConversationNotification").mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(nextWrite.promise);
    const first = state().setConversationNotificationLevel("a", "muted");
    const second = state().setConversationNotificationLevel("a", "mentions");
    firstWrite.resolve({ level: "muted" });
    await Promise.resolve();
    expect(api).toHaveBeenCalledTimes(2);
    notify("me", { id: "a", notificationLevel: "muted" });
    const during = state().conversations.a.notificationLevel;
    nextWrite.resolve({ level: "mentions" });
    await Promise.all([first, second]);
    expect(during).toBe("mentions");
    expect(state().conversations.a.notificationLevel).toBe("mentions");
  });
});
