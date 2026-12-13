import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiV1, type ThreadReplyItem, type ThreadViewResponse } from "@/shared/lib/api-v1";
import { useLaneStore } from "@/entities/lane/store";
import { useWorkspaceStore, type V1Conversation, type V1Message } from "./store";
import { observeOpenMedia } from "./open-media";
import { protectSummary, visibleSearch } from "./message-recalls";

const stamp = "2026-12-12T01:00:00Z";
const state = useWorkspaceStore.getState;
const room: V1Conversation = {
  id: "room", title: "测试群", kind: "group", unreadCount: 3, mentionCount: 1,
  pinnedMessageIds: [], memberIds: ["me", "peer"], lastMessageText: "最新预览", lastMessageAt: stamp,
};
const row = (id: string): V1Message => ({
  id, plainText: "原文" + id, conversationId: room.id, senderId: "peer", senderName: "同事", createdAt: stamp, reactions: {},
});
const reply = (id: string): ThreadReplyItem => ({
  id, threadRootId: "root", conversationId: room.id, alsoSendToChannel: false, createdAt: stamp,
  authorName: "同事", authorId: "peer", plainText: "话题原文" + id,
});
const topic: ThreadViewResponse = {
  rootMessageId: "root", threadTitle: "原话题标题", replyCount: 2, replies: [reply("old"), reply("keep")],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

function recall(id: string, conversation: Record<string, unknown> = {}) {
  state().applyRealtimeEvent({
    type: "message.recalled", conversationId: room.id, targetId: id, createdAt: stamp,
    payload: { conversation },
  });
}

describe("Workspace recall projections", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(), currentUser: { id: "me", role: "member", displayName: "我" },
      authStatus: "authenticated", conversations: { room }, conversationOrder: ["room"],
      messagesByConv: {}, threadsByRootId: { root: topic },
    }, true);
    useLaneStore.setState(useLaneStore.getInitialState(), true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useLaneStore.setState(useLaneStore.getInitialState(), true);
  });

  it.each([
    ["同名全员", "@所有人", [{ type: "mention", userId: "other", label: "所有人" }], 0],
    ["成员标签", "@all", [{ type: "mention", userId: "other", label: "all" }], 0],
    ["同名本人", "@同名", [{ type: "mention", userId: "me", label: "同名" }], 1],
    ["完整广播", "提示 @所有人。", [{ type: "text", text: "提示 @所有人。" }], 1],
    ["旧摘要", "@ALL!", [], 1],
    ["普通文字", "@所有人的日程", [{ type: "text", text: "@所有人的日程" }], 0],
    ["链接标签", "@all", [{ type: "link", url: "https://example.test/", label: "@all" }], 0],
  ] as const)("counts %s by recipient on arrival, replay and recall", (_name, plainText, blocks, count) => {
    useWorkspaceStore.setState({ conversations: { room: { ...room, unreadCount: 0, mentionCount: 0 } } });
    const event = {
      type: "message.created", conversationId: room.id, createdAt: stamp,
      payload: { message: { id: "hit", conversationId: room.id, authorId: "peer", plainText, createdAt: stamp, content: { blocks } } },
    };
    state().applyRealtimeEvent(event);
    state().applyRealtimeEvent(event);
    expect(state().conversations.room).toMatchObject({ unreadCount: 1, mentionCount: count });
    recall("hit");
    expect(state().conversations.room).toMatchObject({ unreadCount: 0, mentionCount: 0 });
  });

  it("closes media across both trust lanes without disturbing a repeated selection", () => {
    const lane = useLaneStore.getState;
    const file = {
      id: "file", sourceMessageId: "root", conversationId: "room",
      fileName: "入口.png", mimeType: "image/png", url: "/preview",
    };
    lane().setActiveLane("workspace");
    lane().openFileInspector(file);
    lane().openLightbox([file], 0);
    lane().setActiveLane("workspace");
    expect(lane().lightboxOpen).toBe(true);
    lane().setActiveLane("p2p");
    expect(lane()).toMatchObject({ inspectorFile: null, inspectorOpen: false, lightboxOpen: false, lightboxItems: [] });
    lane().openLightbox([{ id: "photo", url: "blob:private", fileName: "相片", mimeType: "image/png" }], 0);
    lane().setEntryView("workspace");
    expect(lane()).toMatchObject({ activeLane: "workspace", lightboxOpen: false, lightboxItems: [], lightboxIndex: 0 });
  });

  it("removes a hidden neighbor and closes current media on a root recall in a refreshed window", () => {
    const lane = useLaneStore.getState;
    const album = ["a", "b", "c"].map((id) => ({
      id, sourceMessageId: id, conversationId: "room", threadRootId: id === "b" ? "root" : undefined,
      fileName: id + ".png", mimeType: "image/png", url: "/preview/" + id,
    }));
    const dispose = observeOpenMedia();
    try {
      lane().openFileInspector(album[1]);
      lane().openLightbox(album, 1);
      useWorkspaceStore.setState({ messagesByConv: { room: [row("unrelated")] } });
      expect(lane().lightboxItems).toHaveLength(3);
      useWorkspaceStore.setState({ messagesByConv: { room: [{ ...row("a"), hiddenByCurrentUser: true }] } });
      expect(lane().lightboxItems.map((file) => file.id)).toEqual(["b", "c"]);
      expect(lane()).toMatchObject({ lightboxIndex: 0, lightboxOpen: true, inspectorOpen: true });
      useWorkspaceStore.setState({ messagesByConv: { room: [{ ...row("root"), recalledAt: stamp }] } });
      expect(lane()).toMatchObject({ lightboxItems: [], lightboxIndex: 0, lightboxOpen: false, inspectorOpen: false, inspectorFile: null });
      // A stale search result must not revive the overlay after a snapshot.
      lane().openLightbox(album, 1);
      expect(lane().lightboxOpen).toBe(false);
      lane().openLightbox([{ id: "avatar", url: "/portrait", fileName: "头像", mimeType: "image/png" }], 0);
      useWorkspaceStore.setState({ messagesByConv: {}, conversations: {} });
      expect(lane().lightboxOpen).toBe(true);
    } finally {
      dispose();
    }
  });

  it("closes files after a history response or a conversation update without a standalone recall event", async () => {
    const lane = useLaneStore.getState;
    const photo = {
      id: "photo", sourceMessageId: "a", conversationId: room.id, byteSize: 1024,
      fileName: "入口.png", mimeType: "image/png", url: "/preview",
    };
    const dispose = observeOpenMedia();
    try {
      useWorkspaceStore.setState({ messagesByConv: { room: [{ ...row("a"), attachments: [photo] }] } });
      lane().openLightbox([photo], 0);
      expect(lane().lightboxOpen).toBe(true);
      vi.spyOn(apiV1, "listMessages").mockResolvedValueOnce({ messages: [
        { ...row("a"), recalledAt: stamp }, { ...row("b") },
      ] });
      await state().loadConversationMessages(room.id);
      expect(lane()).toMatchObject({ lightboxOpen: false, lightboxItems: [] });
      lane().openFileInspector({ ...photo, sourceMessageId: "b" });
      expect(lane().inspectorOpen).toBe(true);
      state().applyRealtimeEvent({ type: "conversation.updated", conversationId: room.id, payload: {
        conversation: { id: room.id, latestMessages: [{ ...row("b"), hiddenByCurrentUser: true }] },
      } });
      expect(lane()).toMatchObject({ inspectorFile: null, inspectorOpen: false });
    } finally {
      dispose();
    }
  });

  it("removes a thread-only reply, its preview and an open attachment before a stale reload returns", async () => {
    useWorkspaceStore.setState({ messagesByConv: { room: [{
      ...row("root"), threadReplyCount: 2, threadPreviewReplies: topic.replies,
    }] } });
    const file = { id: "file", sourceMessageId: "old", fileName: "原文件", mimeType: "image/jpeg", url: "/image" };
    useLaneStore.getState().openLightbox([file], 0);
    useLaneStore.getState().openFileInspector(file);
    const pending = deferred<ThreadViewResponse>();
    vi.spyOn(apiV1, "getThread").mockReturnValueOnce(pending.promise);
    const loading = state().loadThread("root", undefined, room.id);
    state().applyRealtimeEvent({ type: "message.recalled", payload: {
      messageId: "old", conversationId: room.id, message: { threadRootId: "root", alsoSendToChannel: false },
    } });
    recall("old");
    expect(state().threadsByRootId.root.replies).toEqual([reply("keep")]);
    expect(state().messagesByConv.room[0]).toMatchObject({ threadReplyCount: 1, threadPreviewReplies: [reply("keep")] });
    expect(useLaneStore.getState()).toMatchObject({ lightboxOpen: false, lightboxItems: [], inspectorFile: null });
    pending.resolve(topic);
    await loading;
    expect(state().threadsByRootId.root).toMatchObject({ replyCount: 1, replies: [reply("keep")] });
    expect(state().conversations.room.unreadCount).toBe(3);
  });

  it("rejects late topic reads and replies after an unloaded root was recalled by target ID", async () => {
    const fetch = deferred<ThreadViewResponse>();
    const send = deferred<ThreadReplyItem>();
    vi.spyOn(apiV1, "getThread").mockReturnValueOnce(fetch.promise);
    vi.spyOn(apiV1, "replyThread").mockReturnValueOnce(send.promise);
    const loading = state().loadThread("root", undefined, room.id);
    const sending = state().sendThreadReply("root", "新内容", false);
    recall("root");
    expect(state().threadsByRootId.root).toBeUndefined();
    fetch.resolve(topic);
    send.resolve(reply("new"));
    await Promise.all([loading, sending]);
    await state().loadThread("root", undefined, room.id);
    expect(apiV1.getThread).toHaveBeenCalledTimes(1);
    await expect(state().sendThreadReply("root", "其他", false)).rejects.toThrow("不可用");
    expect(apiV1.replyThread).toHaveBeenCalledTimes(1);
    expect(state().threadsByRootId.root).toBeUndefined();
    const files = [
      { id: "image", sourceMessageId: "old", threadRootId: "root", fileName: "原附件", byteSize: 1, mimeType: "image/jpeg", createdAt: stamp },
      { id: "safe", sourceMessageId: "other", fileName: "保留", byteSize: 2, mimeType: "image/jpeg", createdAt: stamp },
    ];
    const filtered = visibleSearch({ messages: [reply("old")], files }, state().recalledMessageIds);
    expect(filtered).toEqual({ messages: [], files: [files[1]] });
  });

  it("uses the visible tail for an unopened legacy summary with no local rows, without inserting history", () => {
    recall("tail", {
      unreadCount: 0, firstUnreadMessageId: null,
      latestMessages: [row("early"), row("tail"), { ...row("hidden"), hiddenByCurrentUser: true }],
    });
    expect(state().conversations.room).toMatchObject({
      lastMessageId: "tail", lastMessageText: "消息已撤回", unreadCount: 0, mentionCount: 0,
    });
    expect(state().messagesByConv.room).toBeUndefined();
    expect(protectSummary(room, state().conversations.room, [], state().recalledMessageIds).lastMessageText).toBe("消息已撤回");
  });

  it("applies server unread counters but preserves a different latest message in an unopened legacy conversation", () => {
    recall("early", { latestMessages: [row("early"), row("later")], unreadCount: 1, mentionCount: 0 });
    expect(state().conversations.room).toMatchObject({ lastMessageText: room.lastMessageText, unreadCount: 1, mentionCount: 0 });
    recall("hidden", { latestMessages: [{ ...row("hidden"), hiddenByCurrentUser: true }] });
    expect(state().conversations.room.lastMessageText).toBe(room.lastMessageText);
  });

  it("redacts pages, quote targets and root previews that arrive after the corresponding recall", async () => {
    const stale = deferred<{ messages: Array<Record<string, unknown>> }>();
    vi.spyOn(apiV1, "listMessages").mockReturnValueOnce(stale.promise);
    const request = state().loadConversationMessages(room.id);
    recall("old");
    state().applyRealtimeEvent({ type: "message.created", payload: { message: row("old") } });
    expect(state().messagesByConv.room).toBeUndefined();
    stale.resolve({ messages: [
      { ...row("root"), threadReplyCount: 2, threadPreviewReplies: topic.replies },
      { ...row("old"), attachments: [{ id: "image", fileName: "原附件", mimeType: "image/jpeg", url: "/image", byteSize: 1 }] },
      { ...row("quote"), replyToId: "old" },
    ] });
    await request;
    const rows = state().messagesByConv.room;
    expect(rows.find((m) => m.id === "quote")?.replyToId).toBe("old");
    expect(rows.find((m) => m.id === "old")).toMatchObject({ plainText: "消息已撤回", attachments: undefined });
    expect(rows.find((m) => m.id === "root")?.threadPreviewReplies?.map((m) => m.id)).toEqual(["keep"]);
    expect(JSON.stringify(rows)).not.toMatch(/原文old|原附件/);
  });

  it("removes locally recalled text from the timeline while preserving the sender's deliberate re-edit action", async () => {
    useWorkspaceStore.setState({ messagesByConv: { room: [{ ...row("root"), senderId: "me" }] } });
    vi.spyOn(apiV1, "recallMessage").mockResolvedValue({});
    await state().recallWorkspaceMessage(room.id, "root");
    expect(state().messagesByConv.room[0].plainText).toBe("消息已撤回");
    expect(state().threadsByRootId.root).toBeUndefined();
    expect(state().recalledDrafts.root?.text).toBe("原文root");
    expect(state().conversations.room.lastMessageText).toBe("你撤回了一条消息");
  });
});
