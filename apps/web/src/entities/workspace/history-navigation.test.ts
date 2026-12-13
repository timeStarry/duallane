import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLaneStore } from "@/entities/lane/store";
import { apiV1 } from "@/shared/lib/api-v1";
import { useWorkspaceStore, type V1Conversation } from "./store";

const state = useWorkspaceStore.getState;
const conversation = (id: string): V1Conversation => ({
  id, title: "演示", kind: "group", memberIds: ["me", "peer"], pinnedMessageIds: [], unreadCount: 1, mentionCount: 0,
});
const row = (n: number) => ({
  id: "m" + n, authorId: "peer", authorName: "同事", plainText: "行" + n, createdAt: new Date(n * 1_000).toISOString(),
});
function deferred() {
  let resolve!: (value: { messages: ReturnType<typeof row>[] }) => void;
  const promise = new Promise<{ messages: ReturnType<typeof row>[] }>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("history navigation", () => {
  beforeEach(() => {
    vi.spyOn(apiV1, "listMessages").mockResolvedValue({ messages: [row(99)] });
    useWorkspaceStore.setState({
      currentUser: { id: "me", displayName: "我", role: "member" },
      conversations: { a: conversation("a"), b: conversation("b") },
      activeConversationId: "a", connectionStatus: "connected",
      conversationEntry: {
        conversationId: "a", revision: 1, incomingAtEntry: [], history: "ready", unreadCount: 1, mentionCount: 0,
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  });

  it("retains a distant jump when the latest page arrives last, and fills the gap on demand", async () => {
    const latest = deferred();
    vi.mocked(apiV1.listMessages).mockReturnValueOnce(latest.promise)
      .mockResolvedValueOnce({ messages: [row(1), row(2)] });
    const request = state().loadConversationMessages("a");
    state().jumpToMessage("a", "m1");
    await vi.waitFor(() => expect(state().historyTarget?.state).toBe("located"));
    latest.resolve({ messages: [row(5), row(6)] });
    await request;
    expect(state().messagesByConv.a.map((m) => m.id)).toEqual(["m1", "m2", "m5", "m6"]);
    expect(state().historyGapsByConv.a).toEqual(["m2"]);
    vi.mocked(apiV1.listMessages).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ messages: [row(3), row(4), row(5)] });
    expect(await state().loadHistoryGap("a", "m2")).toBe(false);
    expect(state().historyGapsByConv.a).toEqual(["m2"]);
    expect(await state().loadHistoryGap("a", "m2")).toBe(true);
    expect(apiV1.listMessages).toHaveBeenLastCalledWith("a", { after: "m2", limit: 60 });
    expect(state().historyGapsByConv.a).toEqual([]);
    expect(state().messagesByConv.a.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
  });

  it("ignores a superseded result, including after navigation away and back", async () => {
    const old = deferred();
    vi.mocked(apiV1.listMessages).mockReturnValueOnce(old.promise);
    state().jumpToMessage("a", "m1");
    state().selectConversation("b");
    state().selectConversation("a");
    old.resolve({ messages: [row(1)] });
    await old.promise;
    expect(state().historyTarget).toBeNull();
    expect(state().highlightedMessageId).toBeNull();
    expect(state().messagesByConv.a?.some((m) => m.id === "m1")).toBeFalsy();
  });

  it("does not leave reading blocked when the result is hidden, missing or offline", async () => {
    vi.mocked(apiV1.listMessages).mockResolvedValueOnce({ messages: [{ ...row(3), hiddenByCurrentUser: true }] })
      .mockResolvedValueOnce({ messages: [] }).mockRejectedValueOnce(new Error("offline"));
    for (const id of ["m3", "m4", "m5"]) {
      state().jumpToMessage("a", id);
      await vi.waitFor(() => expect(state().historyTarget).toMatchObject({ messageId: id, state: "failed" }));
      expect(state().highlightedMessageId).toBeNull();
      state().dismissHistoryTarget();
    }
  });

  it("retries only the previously visible row once, even when a newer unseen row arrives", async () => {
    await state().loadConversationMessages("a");
    vi.useFakeTimers();
    const write = vi.spyOn(apiV1, "markConversationRead").mockRejectedValue(new Error("offline"));
    await state().markVisibleConversationRead("a", "m99");
    const last = state().messagesByConv.a[0];
    useWorkspaceStore.setState({ messagesByConv: { a: [last, { ...last, id: "m100" }] } });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(write.mock.calls).toEqual([["a", "m99"], ["a", "m99"]]);
  });

  it("keeps a live recall authoritative over a delayed latest page and never appends an old edit", async () => {
    await state().loadConversationMessages("a");
    const latest = deferred();
    vi.mocked(apiV1.listMessages).mockReturnValueOnce(latest.promise);
    const pending = state().loadConversationMessages("a");
    state().applyRealtimeEvent({ type: "message.edited", payload: {
      conversationId: "a", message: { ...row(2), editedAt: "2026-12-01T00:00:00Z" },
    } });
    expect(state().messagesByConv.a.map((m) => m.id)).toEqual(["m99"]);
    state().applyRealtimeEvent({ type: "message.recalled", payload: {
      conversationId: "a", message: { ...row(99), recalledAt: "2026-12-01T00:01:00Z" },
    } });
    latest.resolve({ messages: [row(99)] });
    await pending;
    expect(state().messagesByConv.a[0].recalledAt).toBeTruthy();
    state().applyRealtimeEvent({ type: "message.created", payload: { conversationId: "a", message: row(99) } });
    expect(state().messagesByConv.a[0].recalledAt).toBeTruthy();
  });

  it("keeps the newest summary and activity order when older creations arrive late or twice", async () => {
    useWorkspaceStore.setState({ conversationOrder: ["b", "a"] });
    const create = (conv: string, index: number) => state().applyRealtimeEvent({
      type: "message.created", payload: { conversationId: conv, message: row(index) },
    });
    create("a", 102);
    create("b", 104);
    create("a", 101);
    create("a", 102);
    expect(state().messagesByConv.a.map((m) => m.id)).toEqual(["m101", "m102"]);
    expect(state().conversations.a.lastMessageText).toBe("行102");
    expect(state().conversationOrder).toEqual(["b", "a"]);
    create("a", 105);
    expect(state().conversationOrder).toEqual(["a", "b"]);
  });

  it("updates the exact last message without inventing a partial timeline", () => {
    const last = row(201);
    useWorkspaceStore.setState({
      conversations: { a: { ...conversation("a"), lastMessageId: last.id, lastMessageText: last.plainText,
        lastMessageAt: last.createdAt } },
    });
    state().applyRealtimeEvent({ type: "message.edited", payload: {
      conversationId: "a", message: { ...last, plainText: "修订" },
    } });
    expect(state().conversations.a.lastMessageText).toBe("修订");
    expect(state().messagesByConv.a || []).toEqual([]);
  });

  it("removes a departed room, its cached content and open overlays even with late traffic", async () => {
    await state().loadConversationMessages("a");
    state().setDraft("a", "不再显示");
    state().setDraft("b", "继续编辑");
    const old = deferred();
    vi.mocked(apiV1.listMessages).mockReturnValueOnce(old.promise);
    state().jumpToMessage("a", "m7");
    useWorkspaceStore.setState({
      historyGapsByConv: { a: ["m99"] },
      threadsByRootId: { m99: { rootMessageId: "m99", replies: [], replyCount: 0 } },
    });
    useLaneStore.getState().openThreadInspector("m99");
    state().applyRealtimeEvent({ type: "conversation.member_removed", targetId: "me", conversationId: "a",
      payload: { userId: "me", conversationId: "a" } });
    old.resolve({ messages: [row(7)] });
    await old.promise;
    state().applyRealtimeEvent({ type: "message.created", payload: { conversationId: "a", message: row(100) } });
    expect(state().conversations.a).toBeUndefined();
    expect(state().messagesByConv.a).toBeUndefined();
    expect(state().historyGapsByConv.a).toBeUndefined();
    expect(state().threadsByRootId.m99).toBeUndefined();
    expect(state().historyTarget).toBeNull();
    expect(state().highlightedMessageId).toBeNull();
    expect(state().drafts.a).toBeUndefined();
    expect(state().drafts.b.text).toBe("继续编辑");
    expect(useLaneStore.getState().inspectorOpen).toBe(false);
  });
});
