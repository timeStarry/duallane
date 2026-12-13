import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiV1, ApiClientError } from "@/shared/lib/api-v1";
import { useEmoteStore } from "@/entities/emote/store";
import { useWorkspaceStore, type V1Message } from "./store";
import { addHistoryPage, reconcileSnapshot } from "./history-window";

const state = useWorkspaceStore.getState;
const original: V1Message = {
  id: "m", conversationId: "group", senderId: "me", senderName: "我",
  plainText: "原文[文件]", blocks: [{ type: "text", text: "**原文**" }],
  attachments: [{ id: "f", fileName: "合同.pdf", byteSize: 20, mimeType: "application/pdf", url: "/f" }],
  createdAt: "2026-12-01T09:00:00Z", reactions: {},
};
const stamp = "2026-12-01T10:00:00.123456Z";
const personal = { type: "mention" as const, userId: "B", label: "所有人" };
const row = () => state().messagesByConv.group[0];

function project(blocks: V1Message["blocks"], editedAt: string, plainText: string) {
  state().applyRealtimeEvent({
    type: "message.edited", conversationId: "group", targetId: "m",
    payload: { message: { id: "m", conversationId: "group", authorId: "me", createdAt: original.createdAt,
      plainText, editedAt, content: { blocks } } },
  });
}

beforeEach(() => {
  useWorkspaceStore.setState({
    ...useWorkspaceStore.getInitialState(),
    authStatus: "authenticated", currentUser: { id: "me", displayName: "我", role: "member" },
    conversations: { group: {
      id: "group", kind: "group", title: "共同会话", memberIds: ["me", "B", "C"],
      unreadCount: 0, mentionCount: 0, pinnedMessageIds: [],
    } },
    members: { B: { id: "B", role: "member", displayName: "改名后" } },
    messagesByConv: { group: [original] }, conversationOrder: ["group"],
  }, true);
  vi.spyOn(useEmoteStore.getState(), "showToast").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

describe("Workspace edit revisions", () => {
  it("sends the opened revision and never guesses a timestamp after a legacy acknowledgement", async () => {
    const edit = vi.spyOn(apiV1, "editMessage").mockResolvedValueOnce({ ok: true, editedAt: stamp, plainText: "新文[文件]" })
      .mockResolvedValueOnce({ ok: true });
    expect(await state().editWorkspaceMessage("group", "m", "  **新文**  ")).toBe(true);
    expect(edit).toHaveBeenCalledWith("m", "**新文**", { expectedEditedAt: "" });
    expect(row()).toMatchObject({ editedAt: stamp, plainText: "新文[文件]", attachments: original.attachments,
      blocks: [{ type: "text", text: "**新文**" }] });
    expect(state().conversations.group.lastMessageText).toBe("新文[文件]");
    expect(await state().editWorkspaceMessage("group", "m", "再次修改")).toBe(true);
    expect(edit).toHaveBeenLastCalledWith("m", "再次修改", { expectedEditedAt: stamp });
    expect(row().editedAt).toBe(stamp);
  });

  it("accepts its own earlier realtime projection even if the attachment and Markdown summary differ", async () => {
    vi.spyOn(apiV1, "editMessage").mockImplementationOnce(async () => {
      project([{ type: "text", text: "**更新**" }], stamp, "更新[文件]");
      return { ok: true, editedAt: stamp };
    });
    expect(await state().editWorkspaceMessage("group", "m", "**更新**")).toBe(true);
    expect(row()).toMatchObject({ plainText: "更新[文件]", editedAt: stamp, attachments: original.attachments });
  });

  it.each(["socket", "http"])("preserves the raw source when %s wins the race with a preview-only edit event", async (first) => {
    const summary = "更新[文件]";
    const sparse = () => project(undefined, "2026-12-01T10:00:00.123456000Z", summary);
    vi.spyOn(apiV1, "editMessage").mockImplementationOnce(async () => {
      if (first === "socket") sparse();
      return { ok: true, editedAt: stamp, plainText: summary };
    });
    expect(await state().editWorkspaceMessage("group", "m", "**更新**")).toBe(true);
    if (first === "http") sparse();
    expect(row()).toMatchObject({ plainText: summary, blocks: [{ type: "text", text: "**更新**" }], attachments: original.attachments });
  });

  it("keeps another device's newer projection even if recipients have the same visible label", async () => {
    project([personal], stamp, "@所有人");
    const opened = row();
    const latest = "2026-12-01T10:01:01.123456Z";
    vi.spyOn(apiV1, "editMessage").mockImplementationOnce(async () => {
      project([{ ...personal, userId: "C" }], latest, "@所有人");
      return { ok: true, editedAt: "2026-12-01T10:00:01.123456Z" };
    });
    expect(await state().editWorkspaceMessage("group", "m", "@所有人", {
      target: opened, mentions: [{ userId: "B", label: "所有人", start: 0 }],
    })).toBe(false);
    expect(row()).toMatchObject({ editedAt: latest, blocks: [{ ...personal, userId: "C" }] });
  });

  it("never rolls back a newer sub-millisecond edit to an earlier or missing event revision", () => {
    project([personal], stamp, "@所有人");
    project([{ type: "text", text: "旧版" }], "2026-12-01T10:00:00.123455999Z", "旧版");
    project([{ type: "text", text: "无版本" }], "", "无版本");
    expect(row()).toMatchObject({ editedAt: stamp, plainText: "@所有人", blocks: [personal] });
    expect(state().conversations.group.lastMessageText).toBe("@所有人");
  });

  it("compares equivalent zone offsets and trailing zeros without rewriting the opened timestamp", async () => {
    project(original.blocks, "2026-12-01T18:00:00.123456000+08:00", original.plainText);
    const opened = row();
    project(original.blocks, stamp, original.plainText);
    const edit = vi.spyOn(apiV1, "editMessage").mockImplementationOnce(async () => {
      project([{ type: "text", text: "**更新**" }], "2026-12-01T10:00:00.123457Z", "更新[文件]");
      return { ok: true, editedAt: "2026-12-01T10:00:00.123457000Z" };
    });
    expect(await state().editWorkspaceMessage("group", "m", "**更新**", { target: opened })).toBe(true);
    expect(edit).toHaveBeenCalledWith("m", "**更新**", { expectedEditedAt: opened.editedAt });
    expect(row().plainText).toBe("更新[文件]");
  });

  it("orders a delayed HTTP acknowledgement against intermediate and later realtime edits", async () => {
    const edit = vi.spyOn(apiV1, "editMessage");
    edit.mockImplementationOnce(async () => {
      project([{ type: "text", text: "中间版本" }], stamp, "中间版本");
      return { ok: true, editedAt: "2026-12-01T10:00:00.123457Z" };
    });
    expect(await state().editWorkspaceMessage("group", "m", "最终版本")).toBe(true);
    expect(row().plainText).toBe("最终版本");
    edit.mockImplementationOnce(async () => {
      project([{ type: "text", text: "更新版本" }], "2026-12-01T10:00:00.123459Z", "更新版本");
      return { ok: true, editedAt: "2026-12-01T10:00:00.123458Z" };
    });
    expect(await state().editWorkspaceMessage("group", "m", "延迟版本")).toBe(false);
    expect(row().plainText).toBe("更新版本");
  });

  it("keeps the newest body against an older reconnect snapshot and accepts newer history without undoing recalls", () => {
    const newer = { ...original, plainText: "@所有人", blocks: [personal], editedAt: stamp };
    const older = { ...original, editedAt: "2026-12-01T10:00:00.123455Z" };
    expect(reconcileSnapshot([newer], [], [older], [newer]).messages).toEqual([newer]);
    expect(reconcileSnapshot([older], [], [newer], [original]).messages).toEqual([newer]);
    expect(addHistoryPage([older], [], [newer]).messages).toEqual([newer]);
    const recalled = { ...original, recalledAt: stamp, plainText: "消息已撤回", blocks: [], attachments: [] };
    expect(addHistoryPage([recalled], [], [newer]).messages).toEqual([recalled]);
  });

  it("stops stale writes before the request and explains a server-side version conflict", async () => {
    const edit = vi.spyOn(apiV1, "editMessage")
      .mockRejectedValueOnce(new ApiClientError("v1.message_changed", "conflict", 409));
    project([{ type: "text", text: "其他端" }], stamp, "其他端");
    expect(await state().editWorkspaceMessage("group", "m", "我的修改", { target: original })).toBe(false);
    expect(edit).not.toHaveBeenCalled();
    expect(await state().editWorkspaceMessage("group", "m", "我的修改")).toBe(false);
    expect(useEmoteStore.getState().showToast).toHaveBeenLastCalledWith(expect.stringContaining("其他设备"));
    expect(row().plainText).toBe("其他端");
  });

  it("never turns a protected personal @ into a broadcast or substitutes a different recipient", async () => {
    project([personal], stamp, "@所有人");
    const edit = vi.spyOn(apiV1, "editMessage").mockResolvedValue({ ok: true });
    expect(await state().editWorkspaceMessage("group", "m", "@所有人 新内容", { target: row() })).toBe(false);
    expect(useEmoteStore.getState().showToast).toHaveBeenLastCalledWith(expect.stringContaining("通知所有人"));
    expect(await state().editWorkspaceMessage("group", "m", "@所有人 新内容", {
      target: row(), mentions: [{ start: 0, userId: "C", label: "所有人" }],
    })).toBe(false);
    expect(edit).not.toHaveBeenCalled();
  });
});
