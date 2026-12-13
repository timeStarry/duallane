import { describe, expect, it } from "vitest";
import { conversationRows, latestAttachmentCount, type ConversationFilter, type ConversationKindFilter } from "./conversation-list";
import type { V1Conversation, V1User } from "./store";

function conversation(id: string, kind: V1Conversation["kind"], peer = "colleague"): V1Conversation {
  return { id, title: id, kind, memberIds: ["me", peer], pinnedMessageIds: [], unreadCount: 0, mentionCount: 0 };
}

describe("verified attachment summaries", () => {
  const attachments = ["one", "two", "three"].map((id) => ({
    id, fileName: id, mimeType: "text/plain", byteSize: 4, url: "/download",
  }));
  const tail = {
    id: "latest", conversationId: "group", createdAt: "2026-12-13T06:00:00Z",
    plainText: "安排[文件][文件][文件]", attachments,
  };
  const group = { id: "group", lastMessageId: "latest", lastMessageAt: tail.createdAt };

  it("counts files only for the matching visible message, with a timestamp fallback for snapshots", () => {
    expect(latestAttachmentCount(group, tail)).toBe(3);
    expect(latestAttachmentCount({ id: "group", lastMessageAt: tail.createdAt }, tail)).toBe(3);
    expect(latestAttachmentCount({ ...group, lastMessageId: "different" }, tail)).toBe(0);
    expect(latestAttachmentCount({ id: "group" }, tail)).toBe(0);
    expect(latestAttachmentCount(group, { ...tail, conversationId: "other" })).toBe(0);
    expect(latestAttachmentCount(group, { ...tail, hiddenByCurrentUser: true })).toBe(0);
    expect(latestAttachmentCount(group, { ...tail, recalledAt: tail.createdAt })).toBe(0);
    expect(latestAttachmentCount(group, undefined)).toBe(0);
  });

  it("never infers attachments from literal user text or an old file list", () => {
    expect(latestAttachmentCount(group, { ...tail, attachments: [] })).toBe(0);
    expect(latestAttachmentCount(group, { ...tail, plainText: "文字[文件]" })).toBe(0);
    expect(latestAttachmentCount(group, { ...tail, plainText: "[文件]", attachments: attachments.slice(1) })).toBe(0);
  });
});

const members: Record<string, V1User> = {
  colleague: { id: "colleague", displayName: "老林", role: "member", nickname: "小明", handle: "LinM" },
  robot: { id: "robot", displayName: "值班助手", role: "bot" },
};
const conversations = {
  notes: conversation("notes", "saved"),
  group: { ...conversation("group", "group", "robot"), mentionCount: 1, unreadCount: 2 },
  human: conversation("human", "direct"),
  bot: conversation("bot", "direct", "robot"),
  system: conversation("system", "direct", "usr_system_alpha"),
};
const rows = (filter: ConversationFilter, query = "", kind: ConversationKindFilter = "all") => conversationRows({
  members, conversations, currentUserId: "me", query, filter, kind,
  conversationOrder: ["group", "human", "bot", "system", "notes", "system"],
  pinnedConversationIds: ["missing", "human", "group", "notes", "human"],
});

describe("conversation list", () => {
  it("keeps saved first, then explicit pins, followed by store activity order", () => {
    expect(rows("all").map(({ conv, isPinned }) => [conv.id, isPinned])).toEqual([
      ["notes", false], ["human", true], ["group", true], ["bot", false], ["system", false],
    ]);
  });

  it("only counts bot direct conversations and trusts the server unread projections", () => {
    expect(rows("all", "", "bot").map(({ conv }) => conv.id)).toEqual(["bot", "system"]);
    expect(rows("all", "", "direct").map(({ conv }) => conv.id)).toEqual(["human"]);
    expect(rows("unread", "", "bot")).toEqual([]);
    expect(rows("mentions", "", "group").map(({ conv }) => conv.id)).toEqual(["group"]);
    expect(rows("all", "", "group").map(({ conv }) => conv.id)).toEqual(["group"]);
    for (const filter of ["unread", "mentions"] as const) {
      expect(rows(filter).map(({ conv }) => conv.id)).toEqual(["group"]);
    }
  });

  it("finds a direct contact by the visible name, original name or handle without matching group members", () => {
    for (const query of ["老林", " 明 ", "linM"]) {
      expect(rows("all", query).map(({ displayTitle }) => displayTitle)).toEqual(["老林"]);
    }
    expect(rows("unread", "林")).toEqual([]);
  });
});
