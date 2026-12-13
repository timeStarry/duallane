import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClientError, apiV1 as api } from "@/shared/lib/api-v1";
import { useEmoteStore } from "@/entities/emote/store";
import { useWorkspaceStore } from "./store";
import { createPinWrites } from "./pin-writes";

const read = useWorkspaceStore.getState;
let epoch = 0;
function signedIn(actor = "alice") {
  const group = {
    id: "group", kind: "group" as const, title: "共同群", memberIds: ["alice", "bob"],
    pinnedMessageIds: ["first", "second"], unreadCount: 0, mentionCount: 0,
  };
  useWorkspaceStore.setState({
    ...useWorkspaceStore.getInitialState(),
    sessionEpoch: ++epoch, authStatus: "authenticated",
    currentUser: { id: actor, displayName: actor, role: "member" },
    conversations: {
      group,
      other: { ...group, id: "other", pinnedMessageIds: [] },
      saved: { ...group, id: "saved", kind: "saved", pinnedMessageIds: [] },
    },
    conversationOrder: ["group", "other", "saved"],
    pinnedConversationIds: [], userPreferences: { bio: "原简介", pinnedConversationIds: [] },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function ack(messageId: string, pinned: boolean, seq: number) {
  read().applyRealtimeEvent({
    type: pinned ? "message.pinned" : "message.unpinned", seq,
    payload: { conversationId: "group", messageId },
  });
}

const feedback = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  feedback.mockClear();
  vi.spyOn(useEmoteStore.getState(), "showToast").mockImplementation(feedback);
  vi.spyOn(api, "pinMessage").mockResolvedValue({ pinned: true });
  vi.spyOn(api, "unpinMessage").mockResolvedValue({ pinned: false });
  vi.spyOn(api, "savePreferences").mockResolvedValue({ saved: true });

  signedIn();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
});

describe("Workspace pin writes", () => {
  it.each([403, 404, 0])("restores only the failed message and keeps other arrivals after %i", async (status) => {
    const request = deferred<{ pinned: boolean }>();
    vi.mocked(api.unpinMessage).mockReturnValueOnce(request.promise);
    const pending = read().togglePinMessage("group", "first");
    expect(read().conversations.group.pinnedMessageIds).toEqual(["second"]);
    ack("new", true, 10);
    request.reject(status ? new ApiClientError("pin", "private detail", status) : new Error("private detail"));
    await expect(pending).resolves.toBeUndefined();
    expect(read().conversations.group.pinnedMessageIds).toEqual(["new", "first", "second"]);
    expect(feedback).toHaveBeenCalledTimes(1);
    expect(feedback.mock.calls[0][0]).not.toContain("private detail");
  });

  it("honors newer server receipts even when HTTP fails, ignoring older duplicates", async () => {
    const request = deferred<{ pinned: boolean }>();
    vi.mocked(api.pinMessage).mockReturnValueOnce(request.promise);
    const pending = read().togglePinMessage("group", "new");
    ack("new", true, 20);
    request.reject(new Error("lost response"));
    await pending;
    expect(read().conversations.group.pinnedMessageIds).toEqual(["new", "first", "second"]);
    expect(feedback).not.toHaveBeenCalled();
    ack("new", false, 21);
    ack("new", true, 20);
    expect(read().conversations.group.pinnedMessageIds).toEqual(["first", "second"]);
  });

  it("serializes repeated taps on the same message and retains the last intent across echoes", async () => {
    const request = deferred<{ pinned: boolean }>();
    vi.mocked(api.pinMessage).mockReturnValueOnce(request.promise);
    const on = read().togglePinMessage("group", "new");
    const off = read().togglePinMessage("group", "new");
    expect(api.unpinMessage).not.toHaveBeenCalled();
    ack("new", true, 15);
    expect(read().conversations.group.pinnedMessageIds).toEqual(["first", "second"]);
    request.resolve({ pinned: true });
    await Promise.all([on, off]);
    expect(api.unpinMessage).toHaveBeenCalledTimes(1);
    expect(read().conversations.group.pinnedMessageIds).toEqual(["first", "second"]);
  });

  it("does not let a delayed echo of the first tap undo a successful second request", async () => {
    const request = deferred<{ pinned: boolean }>();
    const undo = deferred<{ pinned: boolean }>();
    vi.mocked(api.pinMessage).mockReturnValueOnce(request.promise);
    vi.mocked(api.unpinMessage).mockReturnValueOnce(undo.promise);
    const on = read().togglePinMessage("group", "new");
    const off = read().togglePinMessage("group", "new");
    request.resolve({ pinned: true });
    await Promise.resolve();
    expect(api.unpinMessage).toHaveBeenCalledTimes(1);
    ack("new", true, 40);
    undo.resolve({ pinned: false });
    await Promise.all([on, off]);
    expect(read().conversations.group.pinnedMessageIds).toEqual(["first", "second"]);
  });

  it("keeps newer receipts when a slow successful response arrives last", async () => {
    const request = deferred<{ pinned: boolean }>();
    vi.mocked(api.pinMessage).mockReturnValueOnce(request.promise);
    const pending = read().togglePinMessage("group", "new");
    ack("new", true, 31);
    ack("new", false, 32);
    request.resolve({ pinned: true });
    await pending;
    expect(read().conversations.group.pinnedMessageIds).toEqual(["first", "second"]);
    expect(feedback).not.toHaveBeenCalled();
  });

  it("keeps pending edits on screen, confirmed data in cache and unrelated server changes after refresh", async () => {
    const message = deferred<{ pinned: boolean }>();
    const settings = deferred<{ saved: boolean }>();
    vi.mocked(api.pinMessage).mockReturnValueOnce(message.promise);
    vi.mocked(api.savePreferences).mockReturnValueOnce(settings.promise);
    const writes = createPinWrites(read, useWorkspaceStore.setState, api, feedback);
    const msg = writes.togglePinMessage("group", "new");
    const pin = writes.togglePinConversation("group");
    const baseline = writes.capture();
    const conversations = {
      ...read().conversations, group: { ...read().conversations.group, pinnedMessageIds: ["server", "first", "second"] },
    };
    const incoming = { pinnedConversationIds: ["other"], userPreferences: { bio: "服务端简介", pinnedConversationIds: ["other"] } };
    useWorkspaceStore.setState({ conversations, ...writes.reconcile(baseline, conversations, incoming) });
    expect(read().pinnedConversationIds).toEqual(["group", "other"]);
    expect(read().conversations.group.pinnedMessageIds).toEqual(["new", "server", "first", "second"]);
    expect(writes.confirmedShell().conversations.group.pinnedMessageIds).toEqual(["server", "first", "second"]);
    expect(writes.confirmedShell().userPreferences).toEqual(incoming.userPreferences);
    message.reject(new Error("offline"));
    settings.reject(new Error("offline"));
    await Promise.all([msg, pin]);
    expect(read().conversations.group.pinnedMessageIds).toEqual(["server", "first", "second"]);
    expect(read().userPreferences).toEqual(incoming.userPreferences);
  });

  it("serializes full preference snapshots, rebasing later changes after a failed pin", async () => {
    const request = deferred<{ saved: boolean }>();
    vi.mocked(api.savePreferences).mockReturnValueOnce(request.promise);
    const pin = read().togglePinConversation("group");
    const other = read().togglePinConversation("other");
    const edit = read().updateUserPreferences({ bio: "新简介" });
    expect(read().pinnedConversationIds).toEqual(["other", "group"]);
    expect(api.savePreferences).toHaveBeenCalledTimes(1);
    request.reject(new Error("offline"));
    await Promise.all([pin, other, edit]);
    expect(api.savePreferences).toHaveBeenLastCalledWith({ bio: "新简介", pinnedConversationIds: ["other"] });
    expect(read().pinnedConversationIds).toEqual(["other"]);
    expect(read().userPreferences).toEqual({ bio: "新简介", pinnedConversationIds: ["other"] });
    expect(feedback).toHaveBeenCalledTimes(1);
  });

  it("reports a rejected settings write and does not undo a later committed preference", async () => {
    vi.mocked(api.savePreferences).mockResolvedValueOnce({ saved: false });
    await expect(read().updateUserPreferences({ bio: "失败的简介" })).resolves.toBe(false);
    expect(feedback).toHaveBeenCalledTimes(1);
    expect(read().userPreferences.bio).toBe("原简介");
    await expect(read().updateUserPreferences({ bio: "已保存" })).resolves.toBe(true);
    expect(read().userPreferences.bio).toBe("已保存");
    await read().togglePinConversation("saved");
    await read().togglePinConversation("missing");
    expect(api.savePreferences).toHaveBeenCalledTimes(2);
  });

  it("does not restore revoked pins or report stale failures after removal and re-entry", async () => {
    const pin = deferred<{ pinned: boolean }>();
    const preferences = deferred<{ saved: boolean }>();
    vi.mocked(api.pinMessage).mockReturnValueOnce(pin.promise);
    vi.mocked(api.savePreferences).mockReturnValueOnce(preferences.promise);
    const before = read().conversations.group;
    const a = read().togglePinMessage("group", "new");
    const b = read().togglePinConversation("group");
    const c = read().updateUserPreferences({ bio: "继续保存" });
    read().applyRealtimeEvent({ type: "conversation.member_removed", payload: { conversationId: "group", userId: "alice" } });
    expect(read().conversations.group).toBeUndefined();
    expect(read().userPreferences.pinnedConversationIds).toEqual([]);
    useWorkspaceStore.setState({ conversations: { ...read().conversations, group: { ...before, pinnedMessageIds: ["rejoined"] } } });
    pin.reject(new Error("removed"));
    preferences.reject(new Error("removed"));
    await Promise.all([a, b, c]);
    expect(read().conversations.group.pinnedMessageIds).toEqual(["rejoined"]);
    expect(api.savePreferences).toHaveBeenLastCalledWith({ bio: "继续保存", pinnedConversationIds: [] });
    expect(feedback).not.toHaveBeenCalled();
  });

  it("drops queued writes, errors and late receipts from the previous login", async () => {
    const pin = deferred<{ pinned: boolean }>();
    const preferences = deferred<{ saved: boolean }>();
    vi.mocked(api.pinMessage).mockReturnValueOnce(pin.promise);
    vi.mocked(api.savePreferences).mockReturnValueOnce(preferences.promise);
    const a = read().togglePinMessage("group", "new");
    const b = read().togglePinMessage("group", "new");
    const c = read().togglePinConversation("group");
    const d = read().updateUserPreferences({ bio: "仅 Alice" });
    signedIn("bob");
    await read().updateUserPreferences({ bio: "仅 Bob" });
    pin.reject(new Error("old login"));
    preferences.reject(new Error("old login"));
    await Promise.all([a, b, c, d]);
    expect(read().userPreferences).toEqual({ bio: "仅 Bob", pinnedConversationIds: [] });
    expect(api.unpinMessage).not.toHaveBeenCalled();
    expect(api.savePreferences).toHaveBeenCalledTimes(2);
    expect(feedback).not.toHaveBeenCalled();
  });

  it("keeps preview changes local", async () => {
    useWorkspaceStore.setState({ isPreviewMode: true });
    await read().togglePinMessage("group", "new");
    await read().togglePinConversation("group");
    await expect(read().updateUserPreferences({ bio: "预览" })).resolves.toBe(true);
    expect(read().pinnedConversationIds).toEqual(["group"]);
    expect(read().conversations.group.pinnedMessageIds[0]).toBe("new");
    expect(api.pinMessage).not.toHaveBeenCalled();
    expect(api.savePreferences).not.toHaveBeenCalled();
  });
});
