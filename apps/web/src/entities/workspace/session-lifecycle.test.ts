import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiV1, ApiClientError } from "@/shared/lib/api-v1";
import * as storage from "@/shared/lib/draft-db";
import * as direct from "@/shared/lib/p2p-lane";
import * as browserSession from "@/shared/lib/workspace-session";
import { useEmoteStore } from "@/entities/emote/store";
import { useLaneStore } from "@/entities/lane/store";
import { appendDraftMention } from "./draft-mentions";
import { useWorkspaceStore } from "./store";

const state = useWorkspaceStore.getState;
const bootstrap = (id: string) => ({
  auth: { currentUser: { id, displayName: id, role: "member" } },
  preferences: {},
  conversations: [
    { id: "group", type: "group", title: "共同会话", memberIds: ["A", "B"] },
    { id: "saved-" + id, type: "saved", memberIds: [id] },
  ],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubGlobal("window", {
    location: { pathname: "/workspace", search: "", hash: "", origin: "https://example.test" },
    history: { replaceState: vi.fn() },
  });
  vi.stubGlobal("WebSocket", undefined);
  vi.spyOn(apiV1, "listMessages").mockResolvedValue({ messages: [] });
  vi.spyOn(apiV1, "getBootstrap").mockResolvedValue(bootstrap("A"));
  vi.spyOn(apiV1, "logout").mockResolvedValue({});
  vi.spyOn(useEmoteStore.getState(), "loadEmoteState").mockResolvedValue();
});

afterEach(() => {
  vi.useRealTimers();
  state().leaveP2PRoom();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  useLaneStore.setState(useLaneStore.getInitialState(), true);
  useEmoteStore.setState(useEmoteStore.getInitialState(), true);
});

describe("Workspace realtime session boundaries", () => {
  function browserSockets() {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    class Socket extends EventTarget {
      constructor() {
        super();
        sockets.push(this);
      }
      send = vi.fn();
      close = vi.fn(() => { this.dispatchEvent(new Event("close")); });
      receiveMessage(conversationId: string, seq: number) {
        this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ type: "event", event: {
            type: "message.created", seq, conversationId,
            payload: { message: {
              id: "msg-" + seq, conversationId, authorId: "B", plainText: "消息 " + seq,
              createdAt: "2026-10-10T12:00:00.000Z",
            } },
          } }),
        }));
      }
      rejectIdentity() {
        this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ type: "error", error: { code: "auth.required" } }),
        }));
      }
    }
    vi.stubGlobal("window", Object.assign(new EventTarget(), window));
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("WebSocket", Socket);
    const verify = vi.spyOn(browserSession, "confirmWorkspaceReconnect").mockResolvedValue(false);
    return { sockets, verify };
  }

  afterEach(() => state().invalidateWorkspaceSession(false));

  it("sends a confirmed identity on hello and never reconnects after an auth rejection", async () => {
    const { sockets, verify } = browserSockets();
    await state().bootstrapWorkspace();
    const [socket] = sockets;
    socket.dispatchEvent(new Event("open"));
    expect(JSON.parse(socket.send.mock.calls[0][0])).toMatchObject({
      type: "hello", version: 1, expectedUserId: "A",
    });
    socket.rejectIdentity();
    expect(state().authStatus).toBe("unauthenticated");
    expect(socket.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    window.dispatchEvent(new Event("online"));
    expect(verify).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
  });

  it("retries a required snapshot after a 503 without acknowledging an undelivered cursor", async () => {
    const { sockets } = browserSockets();
    const saveCursor = vi.spyOn(storage, "setWorkspaceSyncCursor").mockResolvedValue();
    vi.mocked(apiV1.getBootstrap)
      .mockResolvedValueOnce({ ...bootstrap("A"), eventCursor: 90 })
      .mockRejectedValueOnce(new ApiClientError("unavailable", "暂时不可用", 503))
      .mockResolvedValueOnce({ ...bootstrap("A"), eventCursor: 18 });
    await state().bootstrapWorkspace();
    const [socket] = sockets;
    saveCursor.mockClear();
    socket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "sync.required", currentSeq: 16 }),
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(saveCursor).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(state().connectionStatus).not.toBe("connected");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ lastSeq: 18, expectedUserId: "A" });
    expect(saveCursor).toHaveBeenLastCalledWith("A", 18);
  });

  it("keeps new conversations, drafts and unread summaries when a refresh trails the live socket", async () => {
    const { sockets } = browserSockets();
    const forget = vi.spyOn(storage, "forgetWorkspaceConversation").mockResolvedValue();
    const initial = { ...bootstrap("A"), eventCursor: 10 };
    const stale = deferred<Record<string, unknown>>();
    const fresh = deferred<Record<string, unknown>>();
    vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce(initial)
      .mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    await state().bootstrapWorkspace();
    const refresh = state().bootstrapWorkspace();
    sockets[0].receiveMessage("group", 11);
    sockets[0].receiveMessage("new", 12);
    state().setDraft("new", "保留这条草稿");
    const checkLiveState = () => {
      expect(state().conversations.group).toMatchObject({ unreadCount: 1, lastMessageText: "消息 11" });
      expect(state().conversations.new).toMatchObject({ unreadCount: 1, lastMessageText: "消息 12" });
      expect(state().drafts.new?.text).toBe("保留这条草稿");
      expect(forget).not.toHaveBeenCalled();
    };
    checkLiveState();
    stale.resolve(initial);
    await vi.advanceTimersByTimeAsync(0);
    checkLiveState();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    sockets[0].receiveMessage("new", 13);
    fresh.resolve({ ...initial, eventCursor: 12, conversations: [
      { ...initial.conversations[0], unreadCount: 1, lastMessageText: "消息 11" },
      { id: "new", type: "direct", memberIds: ["A", "B"], unreadCount: 1, lastMessageText: "消息 12" },
      initial.conversations[1],
    ] });
    await refresh;
    await vi.advanceTimersByTimeAsync(120_000);
    checkLiveState();
    expect(apiV1.getBootstrap).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ lastSeq: 12, expectedUserId: "A" });
  });

  it("lets a superseding login own recovery while the prior snapshot settles", async () => {
    const { sockets } = browserSockets();
    const recovered = deferred<Record<string, unknown>>();
    const login = deferred<Record<string, unknown>>();
    vi.mocked(apiV1.getBootstrap)
      .mockResolvedValueOnce(bootstrap("A")).mockResolvedValueOnce(bootstrap("A"))
      .mockReturnValueOnce(recovered.promise).mockReturnValueOnce(login.promise);
    await state().bootstrapWorkspace();
    const stale = state().bootstrapWorkspace();
    sockets[0].receiveMessage("new", 11);
    await vi.advanceTimersByTimeAsync(0);
    const switching = state().bootstrapWorkspace();
    recovered.resolve({ ...bootstrap("A"), eventCursor: 11 });
    await stale;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(apiV1.getBootstrap).toHaveBeenCalledTimes(4);
    expect(sockets).toHaveLength(1);
    login.resolve({ ...bootstrap("B"), eventCursor: 1 });
    await switching;
    expect(state().currentUser?.id).toBe("B");
    expect(state().conversations.new).toBeUndefined();
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ lastSeq: 1, expectedUserId: "B" });
  });

  it("bounds failed replacement snapshots and resumes once on connectivity", async () => {
    const { sockets } = browserSockets();
    const initial = { ...bootstrap("A"), eventCursor: 10 };
    vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce(initial).mockResolvedValueOnce(initial)
      .mockRejectedValue(new ApiClientError("unavailable", "暂时不可用", 503));
    await state().bootstrapWorkspace();
    const stale = state().bootstrapWorkspace();
    sockets[0].receiveMessage("group", 11);
    await stale;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state().connectionStatus).toBe("offline");
    expect(state().conversations.group.unreadCount).toBe(1);
    expect(apiV1.getBootstrap).toHaveBeenCalledTimes(7);
    expect(sockets).toHaveLength(1);
    vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce({ ...initial, eventCursor: 4 });
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(apiV1.getBootstrap).toHaveBeenCalledTimes(8);
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ lastSeq: 4 });
  });

  it("retries when leaving a group invalidates a required snapshot", async () => {
    const { sockets } = browserSockets();
    const stale = deferred<Record<string, unknown>>();
    const fresh = bootstrap("A");
    vi.spyOn(apiV1, "leaveGroupConversation").mockResolvedValue({ ok: true, conversationId: "group" });
    vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce(fresh).mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ ...fresh, conversations: fresh.conversations.slice(1), eventCursor: 24 });
    await state().bootstrapWorkspace();
    sockets[0].dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "sync.required" }) }));
    await state().leaveGroup("group");
    stale.resolve(fresh);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state().conversations.group).toBeUndefined();
    expect(apiV1.getBootstrap).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new Event("open"));
    expect(JSON.parse(sockets[1].send.mock.calls[0][0])).toMatchObject({ lastSeq: 24 });
  });

  it("keeps a group created by HTTP during sync until a subsequent snapshot can confirm access", async () => {
    const { sockets } = browserSockets();
    const stale = deferred<Record<string, unknown>>();
    const initial = bootstrap("A");
    const created = { id: "created", type: "group", title: "新群", memberIds: ["A", "B"] };
    vi.spyOn(apiV1, "createGroupConversation").mockResolvedValue({ conversation: created });
    vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce(initial).mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ ...initial, conversations: [...initial.conversations, created] });
    await state().bootstrapWorkspace();
    sockets[0].dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "sync.required" }) }));
    await state().createGroup("新群", ["B"]);
    state().setDraft("created", "开场白");
    stale.resolve(initial);
    await vi.advanceTimersByTimeAsync(0);
    expect(state().drafts.created?.text).toBe("开场白");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(apiV1.getBootstrap).toHaveBeenCalledTimes(3);
    expect(sockets).toHaveLength(2);
    expect(state().drafts.created?.text).toBe("开场白");
  });

  it("pauses repeated network failures, resumes on connectivity and only opens after verification", async () => {
    const { sockets, verify } = browserSockets();
    await state().bootstrapWorkspace();
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(verify).toHaveBeenCalledTimes(4);
    expect(sockets).toHaveLength(1);
    expect(state()).toMatchObject({ connectionStatus: "offline", currentUser: { id: "A" } });
    verify.mockResolvedValue(true);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(verify).toHaveBeenCalledTimes(5);
    expect(sockets).toHaveLength(2);
    sockets[1].dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "ready" }) }));
    expect(state().connectionStatus).toBe("connected");
  });

  it("ignores a delayed connection check and auth frame after another account takes over", async () => {
    const { sockets, verify } = browserSockets();
    const pending = deferred<boolean>();
    verify.mockReturnValueOnce(pending.promise);
    await state().bootstrapWorkspace();
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(1800);
    expect(verify).toHaveBeenCalledTimes(1);
    vi.mocked(apiV1.getBootstrap).mockResolvedValue(bootstrap("B"));
    await state().bootstrapWorkspace();
    pending.resolve(true);
    sockets[0].rejectIdentity();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets).toHaveLength(2);
    expect(state().currentUser?.id).toBe("B");
  });
});

describe("Workspace identity boundaries", () => {
  it("only reads the confirmed account's accessible drafts and scrolls, never shared preview rows", async () => {
    const read = vi.spyOn(storage, "loadWorkspaceDrafts").mockResolvedValue({
      group: { text: "A 的草稿", replyToMessageId: "original" },
      removed: { text: "失去权限的会话" },
    });
    const scroll = vi.spyOn(storage, "loadWorkspaceScrolls").mockResolvedValue({ group: 51, removed: 2 });
    const write = vi.spyOn(storage, "saveWorkspaceDraft").mockResolvedValue();
    const request = state().bootstrapWorkspace();
    expect(read).not.toHaveBeenCalled();
    await request;
    expect(read).toHaveBeenCalledWith("A");
    expect(scroll).toHaveBeenCalledWith("A");
    expect(state().drafts).toEqual({ group: { text: "A 的草稿", replyToMessageId: "original" } });
    expect(state().scrollTops).toEqual({ group: 51 });
    state().setDraft("group", "刚输入的内容", "original");
    expect(write).toHaveBeenCalledWith("A", "group", "刚输入的内容", "original", undefined, undefined);
    await state().bootstrapWorkspace();
    expect(state().drafts.group.text).toBe("刚输入的内容");
    expect(read).toHaveBeenCalledTimes(1);
    window.location.search = "?preview=1";
    await state().bootstrapWorkspace();
    state().setDraft(state().activeConversationId!, "预览草稿");
    expect(write).toHaveBeenCalledTimes(1);
    expect(state().drafts.group).toBeUndefined();
    window.location.search = "";
    vi.mocked(apiV1.getBootstrap).mockResolvedValue(bootstrap("B"));
    read.mockResolvedValue({});
    scroll.mockResolvedValue({});
    await state().bootstrapWorkspace();
    expect(read).toHaveBeenLastCalledWith("B");
    expect(state()).toMatchObject({ isPreviewMode: false, currentUser: { id: "B" }, drafts: {}, scrollTops: {} });
  });

  it("clears local data before a slow sign-out, ignoring earlier bootstrap, send and profile results", async () => {
    await state().bootstrapWorkspace();
    state().setDraft("group", "仅 A 可见", "quoted");
    state().setScrollTop("group", 40);
    useLaneStore.getState().requestMention("group", "A", "原账号");
    useLaneStore.getState().openThreadInspector("root");
    useWorkspaceStore.setState({
      recalledDrafts: { message: { text: "已撤回" } },
      highlightedMessageId: "message",
    });
    const delayed = deferred<Record<string, unknown>>();
    const logoutResponse = deferred<Record<string, unknown>>();
    vi.mocked(apiV1.getBootstrap).mockReturnValueOnce(delayed.promise);
    vi.mocked(apiV1.logout).mockReturnValueOnce(logoutResponse.promise);
    const resync = state().bootstrapWorkspace();
    const sent = deferred<Record<string, unknown>>();
    vi.spyOn(apiV1, "sendMessage").mockReturnValue(sent.promise);
    const send = state().sendWorkspaceMessage("group", "仅 A 发送");
    const profile = deferred<Awaited<ReturnType<typeof apiV1.updateMyProfile>>>();
    vi.spyOn(apiV1, "updateMyProfile").mockReturnValue(profile.promise);
    const update = state().updateMyProfile({ nickname: "原账号" });
    state().setDraft("group", "未发出的草稿");
    const logout = state().logout();
    expect(state()).toMatchObject({
      authStatus: "unauthenticated", currentUser: null, members: {}, drafts: {}, scrollTops: {},
      recalledDrafts: {}, highlightedMessageId: null, messagesByConv: {},
    });
    expect(useLaneStore.getState()).toMatchObject({ pendingMention: null, inspectorOpen: false });
    logoutResponse.resolve({});
    await logout;
    vi.mocked(apiV1.getBootstrap).mockResolvedValue(bootstrap("B"));
    await state().bootstrapWorkspace();
    delayed.resolve(bootstrap("A"));
    sent.resolve({ message: { id: "old", plainText: "仅 A 发送" } });
    profile.resolve({ user: { nickname: "原账号" } });
    await Promise.all([resync, send, update]);
    expect(state().currentUser?.displayName).toBe("B");
    expect(state().conversations.group.lastMessageText).toBeUndefined();
    expect(state().messagesByConv.group).toEqual([]);
  });

  it("only retries an unconfirmed logout after verifying the same account without restoring its data", async () => {
    await state().bootstrapWorkspace();
    vi.mocked(apiV1.logout).mockRejectedValueOnce(new Error("offline"));
    await state().logout();
    expect(state()).toMatchObject({ currentUser: null, logoutWarning: "unconfirmed", members: {} });
    const retry = state().retryLogout();
    await state().retryLogout();
    await retry;
    expect(apiV1.logout).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ currentUser: null, logoutWarning: null, members: {} });
  });

  it("never signs out another account on retry or exposes its messages", async () => {
    await state().bootstrapWorkspace();
    vi.mocked(apiV1.logout).mockRejectedValueOnce(new Error("offline"));
    await state().logout();
    vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce(bootstrap("B"));
    await state().retryLogout();
    expect(apiV1.logout).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ currentUser: null, logoutWarning: "accountChanged", messagesByConv: {} });
    state().dismissLogoutWarning();
    await state().retryLogout();
    expect(apiV1.logout).toHaveBeenCalledTimes(1);
  });

  it("ignores a delayed logout check if a new session has already started", async () => {
    await state().bootstrapWorkspace();
    vi.mocked(apiV1.logout).mockRejectedValueOnce(new Error("offline"));
    await state().logout();
    const pending = deferred<Record<string, unknown>>();
    vi.mocked(apiV1.getBootstrap).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(bootstrap("B"));
    const checking = state().retryLogout();
    await state().bootstrapWorkspace();
    pending.resolve(bootstrap("A"));
    await checking;
    expect(apiV1.logout).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ currentUser: { id: "B" }, logoutWarning: null });
  });

  it("expires typing indicators with one timer per conversation and cancels it on sign-out", async () => {
    vi.useFakeTimers();
    await state().bootstrapWorkspace();
    for (const [userId, duration] of [["B", 2000], ["C", 45000]] as const) {
      state().applyRealtimeEvent({
        type: "conversation.typing",
        payload: { conversationId: "group", userId, expiresAt: new Date(Date.now() + duration).toISOString() },
      });
    }
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(state().typingByConv.group.map((item) => item.userId)).toEqual(["C"]);
    expect(vi.getTimerCount()).toBe(1);
    await state().logout();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("invalidates an in-flight IndexedDB restore on logout, even if the same account returns", async () => {
    const delayed = deferred<Record<string, { text: string }>>();
    const reading = deferred<void>();
    vi.spyOn(storage, "loadWorkspaceDrafts").mockImplementationOnce(() => {
      reading.resolve();
      return delayed.promise;
    }).mockResolvedValue({});
    const pending = state().bootstrapWorkspace();
    await reading.promise;
    await state().logout();
    await state().bootstrapWorkspace();
    state().setDraft("group", "新内容");
    delayed.resolve({ group: { text: "旧数据" } });
    await pending;
    expect(state().drafts.group.text).toBe("新内容");
  });

  it("forgets server data on 401 but does not tear down the independent private lane", async () => {
    await state().bootstrapWorkspace();
    state().setP2PDraft("私密草稿");
    state().setDraft("group", "共享草稿");
    vi.mocked(apiV1.getBootstrap).mockRejectedValueOnce(new ApiClientError("auth.required", "", 401));
    await state().bootstrapWorkspace();
    expect(state()).toMatchObject({
      currentUser: null, authStatus: "unauthenticated", members: {}, conversations: {}, drafts: {},
      p2pDraft: "私密草稿",
    });
  });

  it("keeps a confirmed user's current drafts when a background refresh is offline", async () => {
    await state().bootstrapWorkspace();
    state().setDraft("group", "断线前");
    vi.mocked(apiV1.getBootstrap).mockRejectedValueOnce(new ApiClientError("network.unreachable", "", 0));
    vi.spyOn(apiV1, "getHealth").mockRejectedValue(new Error("offline"));
    await state().bootstrapWorkspace();
    expect(state().authStatus).toBe("authenticated");
    expect(state().drafts.group.text).toBe("断线前");
  });

  it("persists an explicit namesake selection and retries its original ID after trimming and a rename", async () => {
    vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce({
      ...bootstrap("A"),
      members: [{ id: "B", displayName: "小禾" }, { id: "usr_bot_review", displayName: "小禾", role: "bot" }],
      conversations: [{ id: "group", type: "group", title: "共同会话", memberIds: ["A", "B", "usr_bot_review"] }],
    });
    const save = vi.spyOn(storage, "saveWorkspaceDraft").mockResolvedValue();
    await state().bootstrapWorkspace();
    const draft = appendDraftMention({ text: "  @小禾\n  ", replyToMessageId: "quote" }, { userId: "usr_bot_review", label: "小禾" });
    state().setDraft("group", draft);
    expect(save).toHaveBeenCalledWith("A", "group", draft.text, "quote", draft.mentions, undefined);
    const send = vi.spyOn(apiV1, "sendMessage").mockRejectedValueOnce(new Error("断线"))
      .mockResolvedValueOnce({ message: { id: "confirmed", authorId: "A", plainText: draft.text.trim() } });
    state().setDraft("group", "");
    await state().sendWorkspaceMessage("group", draft.text, draft.replyToMessageId, undefined, draft.mentions);
    expect(send.mock.calls[0][2]?.blocks).toEqual([
      { type: "text", text: "@小禾\n  " },
      { type: "mention", userId: "usr_bot_review", label: "小禾" },
    ]);
    state().setDraft("group", "后续输入");
    state().patchMemberLocal("usr_bot_review", { displayName: "新名称" });
    await state().retryWorkspaceMessage("group", state().messagesByConv.group[0].id);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(state().drafts.group.text).toBe("后续输入");
  });

  it("retries one failed send using its original ID, structured mentions and attachments, without consuming new input", async () => {
    await state().bootstrapWorkspace();
    state().patchMemberLocal("B", { displayName: "乙" });
    const pending = deferred<Record<string, unknown>>();
    const send = vi.spyOn(apiV1, "sendMessage").mockRejectedValueOnce(new Error("暂时断线"))
      .mockReturnValueOnce(pending.promise);
    await state().sendWorkspaceMessage("group", "@乙 请查看", "quote", [
      { id: "f1", fileName: "file.txt", byteSize: 2, url: "test", mimeType: "text/plain" },
    ]);
    const failed = state().messagesByConv.group[0];
    expect(failed.status).toBe("failed");
    state().setDraft("group", "不相关的新输入");
    state().patchMemberLocal("B", { displayName: "变更后" });
    const retry = state().retryWorkspaceMessage("group", failed.id);
    await state().retryWorkspaceMessage("group", failed.id);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(send.mock.calls[1][2]?.blocks).toEqual([
      { type: "mention", label: "乙", userId: "B" }, { type: "text", text: " 请查看" },
      { type: "attachment", attachmentId: "f1" },
    ]);
    const accepted = {
      id: "confirmed", clientMessageId: failed.clientMessageId, authorId: "A",
      conversationId: "group", plainText: "@乙 请查看",
    };
    state().applyRealtimeEvent({ type: "message.created", payload: { message: accepted } });
    pending.resolve({ message: accepted });
    await retry;
    expect(state().messagesByConv.group.map((m) => m.id)).toEqual(["confirmed"]);
    expect(state().drafts.group.text).toBe("不相关的新输入");
  });

  it("keeps the original message, list preview and regular draft when an edit fails", async () => {
    await state().bootstrapWorkspace();
    state().applyRealtimeEvent({ type: "message.created", payload: { message: {
      id: "m1", authorId: "A", conversationId: "group", plainText: "原始文字",
    } } });
    state().setDraft("group", "原草稿", "quote");
    vi.spyOn(apiV1, "editMessage").mockRejectedValueOnce(new Error("拒绝"));
    expect(await state().editWorkspaceMessage("group", "m1", "修改文字")).toBe(false);
    expect(state().conversations.group.lastMessageText).toBe("原始文字");
    expect(state().messagesByConv.group[0].plainText).toBe("原始文字");
    expect(state().drafts.group).toEqual({ text: "原草稿", replyToMessageId: "quote" });
  });

  it("keeps a failed sticker pack retryable without publishing a success result or private metadata", async () => {
    await state().bootstrapWorkspace();
    const author = { id: "A", displayName: "A" };
    const pack = {
      id: "pack", name: "收藏", createdAt: new Date().toISOString(), itemCount: 1,
      sharedBy: author, originalCreator: author, canRevoke: true, sharePath: "/pack",
    };
    const send = vi.spyOn(apiV1, "sendMessage").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ message: { id: "confirmed", authorId: "A", plainText: "[表情包] 收藏" } });
    state().setDraft("group", "仍在输入");
    expect(await state().sendStickerPackShare("group", pack)).toBe(false);
    expect(send.mock.calls[0][2]?.blocks).toEqual([{ type: "emote_collection", shareId: "pack" }]);
    await state().loadConversationMessages("group");
    const failed = state().messagesByConv.group[0];
    expect(failed.status).toBe("failed");
    await state().retryWorkspaceMessage("group", failed.id);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(state().messagesByConv.group[0].id).toBe("confirmed");
    expect(state().drafts.group.text).toBe("仍在输入");
  });

  it("ignores a late sticker library update after the account changes", async () => {
    await state().bootstrapWorkspace();
    const pending = deferred<Awaited<ReturnType<typeof apiV1.getEmoteLibrary>>>();
    vi.spyOn(apiV1, "getEmoteLibrary").mockReturnValue(pending.promise);
    const library = useEmoteStore.getState().library;
    const refresh = useEmoteStore.getState().refreshLibrary();
    await state().logout();
    pending.resolve({ ...library, usage: { ...library.usage, totalBytes: 103 } });
    await refresh;
    expect(useEmoteStore.getState().library.usage.totalBytes).toBe(0);
    expect(useEmoteStore.getState().hydrated).toBe(false);
  });

  it("does not consume a regular draft when sending an inline sticker, or roll back the latest preview", async () => {
    await state().bootstrapWorkspace();
    state().setDraft("group", "还在写", "quoted");
    const first = deferred<Record<string, unknown>>();
    vi.spyOn(apiV1, "sendMessage").mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ message: { id: "second", plainText: "最新一条" } });
    const sticker = state().sendWorkspaceMessage("group", "[贴纸]");
    expect(state().drafts.group).toEqual({ text: "还在写", replyToMessageId: "quoted" });
    await state().sendWorkspaceMessage("group", "最新一条");
    first.resolve({ message: { id: "first", plainText: "[贴纸]" } });
    await sticker;
    expect(state().conversations.group.lastMessageText).toBe("最新一条");
  });
});

function roomTransport() {
  vi.stubGlobal("WebSocket", class {});
  const clients: direct.P2PRoomTransportCallbacks[] = [];
  const sendChat = vi.fn().mockResolvedValue(true);
  const sendFile = vi.fn().mockResolvedValue(true);
  vi.spyOn(direct, "connectP2PRoomTransport").mockImplementation((_roomId, _key, callbacks) => {
    clients.push(callbacks);
    return { close: vi.fn(), isOpen: () => true, sendChat, sendFile };
  });
  return { clients, sendChat, sendFile };
}

describe("Private lane room ownership", () => {
  it("keeps the current transport, file queue and draft until the latest valid invite is confirmed", async () => {
    const { clients, sendFile } = roomTransport();
    const first = await direct.generateRoomKeyString();
    await state().joinP2PRoom("one", first);
    const key = state().p2pAesKey;
    await state().sendP2PFile(new File(["queued"], "queue.txt"));
    state().setP2PDraft("保留");
    for (const candidate of [first, "short", "B".repeat(43), "A".repeat(43) + "="]) {
      await state().joinP2PRoom("one", candidate);
      expect(state().pendingP2PInvite).toBeNull();
    }
    const next = await direct.generateRoomKeyString();
    const waiting = deferred<Awaited<ReturnType<typeof direct.deriveAesKey>>>();
    const derive = vi.spyOn(direct, "deriveAesKey").mockReturnValueOnce(waiting.promise);
    const old = state().joinP2PRoom("late", next);
    await state().joinP2PRoom("one", next);
    const confirm = state().pendingP2PInvite;
    expect(confirm).toBeTypeOf("function");
    waiting.resolve(await direct.deriveAesKey(next));
    await old;
    expect(state().pendingP2PInvite).toBe(confirm);
    state().cancelP2PInvite();
    confirm?.();
    derive.mockRejectedValueOnce(new Error("unavailable"));
    await state().joinP2PRoom("one", next);
    expect(state().pendingP2PInvite).toBeNull();
    expect(state().p2pAesKey).toBe(key);
    expect(state().p2pDraft).toBe("保留");
    expect(state().p2pMessages).toHaveLength(1);
    expect(clients).toHaveLength(1);
    clients[0].onPresenceChange({ connectedPeers: 2, remotePeerCount: 1, status: "peer_connected" });
    await vi.waitFor(() => expect(sendFile).toHaveBeenCalledOnce());
    await state().joinP2PRoom("one", next);
    const stale = state().pendingP2PInvite;
    state().leaveP2PRoom();
    stale?.();
    expect(state().p2pRoom).toBeNull();
    expect(clients).toHaveLength(1);
  });

  it.each(["logout", "change", "change-after-expiry", "other-tab"])("clears the private room on %s", async (action) => {
    await state().bootstrapWorkspace();
    await state().joinP2PRoom("one", await direct.generateRoomKeyString());
    state().setP2PDraft("旧账号");
    await state().joinP2PRoom("two", await direct.generateRoomKeyString());
    const stale = state().pendingP2PInvite;
    if (action === "logout") await state().logout();
    else if (action === "other-tab") state().invalidateWorkspaceSession(false, true);
    else {
      if (action === "change-after-expiry") {
        state().invalidateWorkspaceSession(false);
        expect(state().p2pDraft).toBe("旧账号");
      }
      vi.mocked(apiV1.getBootstrap).mockResolvedValueOnce(bootstrap("B"));
      await state().bootstrapWorkspace();
    }
    stale?.();
    expect(state()).toMatchObject({ p2pRoom: null, p2pAesKey: null, p2pDraft: "", pendingP2PInvite: null });
  });

  it("rejects a file read and all socket callbacks that arrive after replacement", async () => {
    const { clients, sendFile } = roomTransport();
    await state().joinP2PRoom("one", await direct.generateRoomKeyString());
    const file = new File(["data"], "private.txt");
    const buffer = deferred<ArrayBuffer>();
    vi.spyOn(file, "arrayBuffer").mockReturnValue(buffer.promise);
    const pending = state().sendP2PFile(file);
    state().setP2PDraft("旧草稿");
    await state().joinP2PRoom("two", await direct.generateRoomKeyString());
    state().pendingP2PInvite?.();
    expect(state().p2pDraft).toBe("");
    clients[1].onPresenceChange({ connectedPeers: 2, remotePeerCount: 1, status: "peer_connected" });
    state().setP2PDraft("新房间");
    buffer.resolve(new ArrayBuffer(4));
    await pending;
    clients[0].onIncomingChat({ id: "old", author: "old", body: "过时", at: "" });
    clients[0].onKeyMismatch();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    clients[0].onIncomingFile({
      id: "old-file", author: "old", caption: "", at: "",
      attachment: { fileName: "past", blobUrl: "blob:old", mimeType: "text/plain", byteSize: 1 },
    });
    expect(revoke).toHaveBeenCalledWith("blob:old");
    expect(sendFile).not.toHaveBeenCalled();
    expect(state().p2pMessages).toEqual([]);
    expect(state().p2pDraft).toBe("新房间");
    expect(state().p2pRoom?.keyMismatchWarning).not.toBe(true);
  });

  it("does not transfer old queued files or erase a text draft when sending a file", async () => {
    const { clients, sendFile } = roomTransport();
    await state().joinP2PRoom("one", await direct.generateRoomKeyString());
    state().setP2PDraft("未随文件发送的文字");
    await state().sendP2PFile(new File(["data"], "private.txt"));
    expect(state().p2pDraft).toBe("未随文件发送的文字");
    const url = state().p2pMessages[0].attachment?.blobUrl;
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    await state().joinP2PRoom("two", await direct.generateRoomKeyString());
    state().pendingP2PInvite?.();
    expect(revoke).toHaveBeenCalledWith(url);
    clients[1].onPresenceChange({ connectedPeers: 2, remotePeerCount: 1, status: "peer_connected" });
    expect(sendFile).not.toHaveBeenCalled();
    expect(state().p2pMessages).toEqual([]);
  });

  it("uses a guest identity and flushes each queued message exactly once across duplicate presence events", async () => {
    const { clients, sendChat } = roomTransport();
    const first = deferred<boolean>();
    sendChat.mockReturnValueOnce(first.promise);
    useWorkspaceStore.setState({ currentUser: { id: "A", displayName: "共享空间昵称", role: "member" } });
    await state().joinP2PRoom("one", await direct.generateRoomKeyString());
    await state().sendP2PMessage("hello");
    await state().sendP2PMessage("next");
    const presence = { connectedPeers: 2, remotePeerCount: 1, status: "peer_connected" } as const;
    clients[0].onPresenceChange(presence);
    clients[0].onPresenceChange(presence);
    expect(sendChat).toHaveBeenCalledTimes(1);
    first.resolve(true);
    await vi.waitFor(() => expect(state().p2pMessages.map((m) => m.deliveryStatus)).toEqual(["sent", "sent"]));
    expect(sendChat).toHaveBeenCalledTimes(2);
    expect(sendChat.mock.calls.map(([m]) => m.author)).toEqual(["直连访客", "直连访客"]);
  });

  it("does not restore a room if its creation completes after leaving", async () => {
    roomTransport();
    const reply = deferred<Awaited<ReturnType<typeof direct.createRemoteP2PRoom>>>();
    const requested = deferred<void>();
    vi.spyOn(direct, "createRemoteP2PRoom").mockImplementation(() => {
      requested.resolve();
      return reply.promise;
    });
    const pending = state().createP2PRoom();
    await requested.promise;
    state().leaveP2PRoom();
    reply.resolve({ roomId: "late", inviteLink: "", expiresAt: "", maxPeers: 2 });
    expect(Boolean(await pending)).toBe(false);
    expect(state().p2pRoom).toBeNull();
    expect(state().p2pAesKey).toBeNull();
  });
});
