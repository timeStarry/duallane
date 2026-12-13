import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseBootstrapPayload, useWorkspaceStore } from "./store";

const state = useWorkspaceStore.getState;
const me = { id: "me", displayName: "我", role: "member" as const };
const peer = {
  id: "peer", kind: "human", nickname: "李明", remark: "设计同事", displayName: "设计同事",
  avatarUrl: "/api/workspace/avatars/peer/4", role: "member",
};
const group = {
  id: "room", type: "group", title: "设计评审", avatarEmoji: "🧭", notificationLevel: "muted",
  members: [me, peer], lastReadSeq: 6, unreadCount: 0, mentionCount: 0,
};
const system = {
  id: "system", conversationId: group.id, kind: "system", authorName: "系统通知",
  plainText: "李明 创建了群聊「设计评审」", createdAt: "2026-12-12T09:00:00Z", creationSeq: 7,
};
const human = {
  id: "human", conversationId: group.id, authorId: "peer", authorName: "李明",
  createdAt: "2026-12-12T09:00:01Z", creationSeq: 8, plainText: "@所有人 确认",
  content: { blocks: [{ type: "text", text: "@所有人 确认" }] },
};
const deliver = (message: Record<string, unknown>, conversation?: Record<string, unknown>) =>
  state().applyRealtimeEvent({ type: "message.created", conversationId: group.id, payload: { message, conversation } });
const create = (conversation: Record<string, unknown>) =>
  state().applyRealtimeEvent({ type: "conversation.created", conversationId: group.id, payload: { conversation } });
const member = (type: "added" | "removed", id: string) =>
  state().applyRealtimeEvent({ type: "conversation.member_" + type, conversationId: group.id, targetId: id,
    payload: { conversationId: group.id, userId: id } });

beforeEach(() => {
  useWorkspaceStore.setState({
    ...useWorkspaceStore.getInitialState(), currentUser: me, authStatus: "authenticated", members: { me },
    bootstrapWorkspace: vi.fn().mockResolvedValue(undefined),
  }, true);
});
afterEach(() => {
  state().invalidateWorkspaceSession(false);
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

describe("Workspace conversation event identity", () => {
  it("uses the viewer's complete group projection when the first row is a system message", () => {
    deliver(system, group);
    member("added", "me");
    expect(state().conversations.room).toMatchObject({
      title: group.title, kind: "group", memberIds: ["me", "peer"], avatarEmoji: "🧭", notificationLevel: "muted",
      unreadCount: 0, mentionCount: 0, lastMessageText: system.plainText,
    });
    expect(state().members.peer).toMatchObject({ displayName: "设计同事", remark: "设计同事" });
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
    expect(state().liveIncomingIdsByConv.room ?? []).toEqual([]);
  });

  it("fills in a sparse placeholder from a direct projection without counting broadcasts or replay twice", () => {
    deliver(system);
    const direct = {
      id: "room", type: "direct", otherMember: peer, members: [me, peer], displayTitle: "设计同事",
      notificationLevel: "mentions", lastReadSeq: 7,
    };
    deliver(human, direct);
    deliver(human, direct);
    expect(state().conversations.room).toMatchObject({
      kind: "direct", title: "设计同事", avatarUrl: peer.avatarUrl, memberIds: ["me", "peer"],
      notificationLevel: "mentions", unreadCount: 1, mentionCount: 0, firstUnreadMessageId: "human",
    });
    expect(state().messagesByConv.room.at(-1)?.senderName).toBe("设计同事");
    expect(state().liveIncomingIdsByConv.room).toEqual(["human"]);
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("uses otherMember for an unseen direct chat without making the current sender the peer", () => {
    deliver({ ...human, authorId: me.id, authorName: "我" }, {
      id: group.id, type: "direct", otherMember: peer, avatarEmoji: null, notificationLevel: "all",
    });
    expect(state().conversations.room).toMatchObject({
      kind: "direct", title: "设计同事", avatarUrl: peer.avatarUrl, unreadCount: 0, memberIds: ["me", "peer"],
    });
    expect(state().members.peer?.remark).toBe("设计同事");
  });

  it("takes a Go creation snapshot with its latest preview before replay and keeps the viewer counts", () => {
    const projected = { ...group, latestMessages: [system, human], unreadCount: 1, mentionCount: 1, firstUnreadMessageId: "human" };
    create(projected);
    expect(state().conversations.room).toMatchObject({
      lastMessageText: human.plainText, lastMessageId: "human", lastMessageAt: human.createdAt, lastMessageSenderName: "设计同事",
    });
    deliver(system, projected);
    deliver(human, projected);
    create(projected);
    expect(state().conversations.room).toMatchObject({
      title: group.title, unreadCount: 1, mentionCount: 1, lastMessageId: "human", firstUnreadMessageId: "human",
    });
    expect(state().messagesByConv.room.map((row) => row.id)).toEqual(["system", "human"]);
    expect(state().conversationOrder).toEqual(["room"]);
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("does not count the already projected first unread row again when a sparse event delivers it", () => {
    deliver(system, { ...group, unreadCount: 1, mentionCount: 1, firstUnreadMessageId: human.id });
    deliver(human);
    deliver(human);
    expect(state().conversations.room).toMatchObject({
      unreadCount: 1, mentionCount: 1, firstUnreadMessageId: human.id, lastMessageId: human.id,
    });
    expect(state().messagesByConv.room.map((row) => row.id)).toEqual([system.id, human.id]);
  });

  it("keeps direct type and participants on the legacy top-level creation shape", () => {
    state().applyRealtimeEvent({
      type: "conversation.created", conversationId: group.id, targetId: group.id, targetType: "conversation",
      payload: { conversationId: group.id, type: "direct", memberIds: [me.id, peer.id] },
    });
    deliver(human);
    expect(state().conversations.room).toMatchObject({
      kind: "direct", memberIds: [me.id, peer.id], unreadCount: 1, mentionCount: 0,
    });
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("keeps the message sequence and read marker across a sparse conversation update", () => {
    deliver({ ...human, forwarded: true }, { ...group, unreadCount: 1, mentionCount: 0, firstUnreadMessageId: human.id });
    state().applyRealtimeEvent({ type: "conversation.updated", conversationId: group.id, payload: {
      conversation: { id: group.id, title: "新名称", latestMessages: [{ ...human, creationSeq: undefined }] },
    } });
    expect(state().messagesByConv.room[0]).toMatchObject({ creationSeq: human.creationSeq, forwarded: true });
    expect(state().conversations.room).toMatchObject({
      title: "新名称", firstUnreadMessageId: human.id, lastReadSeq: 6, unreadCount: 1, mentionCount: 0,
    });
  });

  it("keeps the existing role, pins and pending client row when a peer used the same client ID", () => {
    const snapshot = parseBootstrapPayload({ auth: { currentUser: me }, conversations: [{
      ...group, capabilities: { canRemoveMembers: true }, myGroupRole: "owner", pinnedMessageIds: ["pin"],
      latestMessages: [{ ...human, id: "opt_c", clientMessageId: "c", authorId: me.id, authorName: "我" }],
    }] });
    useWorkspaceStore.setState({ conversations: snapshot.conversations, conversationOrder: snapshot.conversationOrder,
      messagesByConv: snapshot.messagesByConv });
    const incoming = { ...human, clientMessageId: "c" };
    state().applyRealtimeEvent({ type: "conversation.updated", payload: {
      conversation: { id: "room", title: "设计终审", latestMessages: [incoming] },
    } });
    expect(state().conversations.room).toMatchObject({
      title: "设计终审", memberIds: ["me", "peer"], notificationLevel: "muted", avatarEmoji: "🧭",
      capabilities: { canRemoveMembers: true }, myGroupRole: "owner", pinnedMessageIds: ["pin"],
    });
    expect(state().messagesByConv.room.map((row) => row.id).sort()).toEqual(["human", "opt_c"]);
  });

  it("uses a targeted membership delta for peers, and requests a snapshot only when a self join is incomplete", () => {
    deliver(system);
    member("added", "me");
    expect(state().bootstrapWorkspace).toHaveBeenCalledTimes(1);
    create(group);
    member("removed", "peer");
    expect(state().conversations.room.memberIds).toEqual(["me"]);
    member("added", "peer");
    member("added", "peer");
    expect(state().conversations.room.memberIds).toEqual(["me", "peer"]);
    expect(state().bootstrapWorkspace).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("does not recreate a departed room from a late nested event, initially loaded=%s", (loaded) => {
    if (loaded) create(group);
    member("removed", "me");
    state().applyRealtimeEvent({ type: "conversation.created", payload: { conversation: group } });
    deliver(system, group);
    expect(state().conversations.room).toBeUndefined();
    expect(state().messagesByConv.room).toBeUndefined();
    expect(state().conversationOrder).toEqual([]);
    expect(state().bootstrapWorkspace).not.toHaveBeenCalled();
  });

  it("does not use another conversation's projection, messages or membership target", () => {
    deliver(system, { ...group, id: "other" });
    create({ ...group, id: "other" });
    deliver({ ...human, conversationId: "other" }, group);
    expect(state().conversations).toEqual({});
    expect(state().members.peer).toBeUndefined();
    create({ ...group, latestMessages: [{ ...human, conversationId: "other" }] });
    expect(state().messagesByConv.room ?? []).toEqual([]);
    state().applyRealtimeEvent({ type: "conversation.member_removed", conversationId: "room", targetId: "peer",
      payload: { conversationId: "room", userId: "me" } });
    expect(state().conversations.room.memberIds).toEqual(["me", "peer"]);
  });
});
