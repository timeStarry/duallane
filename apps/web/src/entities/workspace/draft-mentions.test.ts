import { describe, expect, it } from "vitest";
import type { WorkspaceDraft } from "@/shared/lib/draft-db";
import type { V1Conversation, V1Message, V1User } from "./store";
import {
  appendDraftMention, buildTextAndMentionBlocks, canEditMessageBody, changeDraftReply, editDraftText,
  messageDraft, prepareMessageEdit, recalledMessageDraft, sameEditDraft, unsafeMemberBroadcast,
} from "./draft-mentions";

const members: Record<string, V1User> = {
  me: { id: "me", displayName: "小江", role: "member" },
  first: { id: "first", displayName: "小禾", role: "member" },
  second: { id: "second", displayName: "小禾", role: "bot" },
  third: { id: "third", displayName: "小林", role: "member" },
};
const group: V1Conversation = {
  id: "group", title: "共同会话", kind: "group", memberIds: Object.keys(members),
  unreadCount: 0, mentionCount: 0, pinnedMessageIds: [],
};
const first = { userId: "first", label: "小禾" };
const second = { userId: "second", label: "小禾" };
const third = { userId: "third", label: "小林" };
const reply = (draft: WorkspaceDraft, to: typeof first) =>
  changeDraftReply(draft, "reply-" + to.userId, to, group, members, "me");
const ids = (draft: WorkspaceDraft, conversation = group, users = members) =>
  buildTextAndMentionBlocks(draft.text, conversation, users, "me", draft.mentions, draft.explicitMentionsOnly)
    .flatMap((block) => block.type === "mention" ? [block.userId] : []);

describe("Workspace draft recipients", () => {
  it("uses explicit choices in new drafts while old drafts retain their original name resolution", () => {
    const fresh = editDraftText(undefined, "@小林 你好", 6);
    expect(ids(fresh)).toEqual([]);
    expect(ids(appendDraftMention(fresh, third))).toEqual(["third"]);
    expect(reply(fresh, third).text).toBe(fresh.text);
    expect(ids(reply(fresh, third))).toEqual([]);
    expect(ids(changeDraftReply(reply(fresh, third)))).toEqual([]);
    expect(ids(editDraftText({ text: "@小林" }, "@小林 你好", 6))).toEqual(["third"]);
  });

  it.each(["所有人", "ALL"])("guards a lost personal @%s across paste, extension, removal and explicit reselection", (label) => {
    const person = { userId: "first", label };
    const chosen = appendDraftMention(undefined, person);
    expect(unsafeMemberBroadcast(chosen, group)).toBe(false);
    expect(unsafeMemberBroadcast(chosen, { ...group, memberIds: ["me"] })).toBe(true);
    const text = "新内容 @" + label + "。";
    const pasted = editDraftText(chosen, text, text.length, undefined, { start: 0, end: chosen.text.length });
    expect(unsafeMemberBroadcast(pasted, group)).toBe(true);
    expect(ids(pasted)).toEqual([]);
    expect(unsafeMemberBroadcast(editDraftText(pasted, "", 0), group)).toBeFalsy();
    const confirmed = editDraftText(pasted, text, text.length, { ...person, start: 4 }, { start: 4, end: text.length });
    expect(unsafeMemberBroadcast(confirmed, group)).toBe(false);
    expect(ids(confirmed)).toEqual(["first"]);
    const extended = editDraftText(chosen, "@" + label + "的日程 ", 1 + label.length + 3);
    expect(unsafeMemberBroadcast(extended, group)).toBe(false);
    expect(unsafeMemberBroadcast(editDraftText(extended, chosen.text, 1 + label.length), group)).toBe(true);
  });

  it("does not turn an address or a broadcast into a member with the same name", () => {
    const users = { ...members, first: { ...members.first, displayName: "team" }, second: { ...members.second, displayName: "ALL" } };
    const text = "support@team.test 通知 @ALL!";
    expect(buildTextAndMentionBlocks(text, group, users, "me")).toEqual([{ type: "text", text }]);
    expect(ids(appendDraftMention({ text: "" }, { userId: "second", label: "ALL" }), group, users)).toEqual(["second"]);
  });

  it("leaves ambiguous names, unknown names and @所有人 as text, but resolves an unambiguous member", () => {
    const text = "@小禾、@陌生人 和 @所有人\n  @小林。";
    expect(buildTextAndMentionBlocks(text, group, members, "me")).toEqual([
      { type: "text", text: "@小禾、@陌生人 和 @所有人\n  " },
      { type: "mention", userId: "third", label: "小林" },
      { type: "text", text: "。" },
    ]);
    expect(ids({ text: "@小林" }, group, { ...members, me: { ...members.me, displayName: "小林" } })).toEqual([]);
  });

  it("uses the chosen ID even when a member is renamed, never retargeting a departed member", () => {
    const selected = appendDraftMention(undefined, second);
    const renamed = { ...members, second: { ...members.second, displayName: "新名称" } };
    expect(ids(selected, group, renamed)).toEqual(["second"]);
    expect(ids(selected, { ...group, memberIds: ["me", "first"] })).toEqual([]);
    expect(ids(editDraftText(selected, "@小河 ", 3))).toEqual([]);
    const extended = editDraftText(selected, "@小禾苗 ", 4);
    expect(ids(editDraftText(extended, "@小禾 ", 3))).toEqual([]);
  });

  it("keeps the right ID when either of two identical tokens is removed and when text is inserted before it", () => {
    const both = appendDraftMention(appendDraftMention(undefined, first), second);
    expect(ids(both)).toEqual(["first", "second"]);
    const removeFirst = editDraftText(both, "@小禾 ", 0);
    expect(ids(removeFirst)).toEqual(["second"]);
    expect(ids(editDraftText(both, "@小禾 ", 4))).toEqual(["first"]);
    expect(ids(editDraftText(removeFirst, "😀\n@小禾 ", 3))).toEqual(["second"]);
  });

  it("replaces just the generated prefix across replies, even for two authors with the same label", () => {
    const original = { text: "  先看 @小禾\n\n  再讨论  " };
    const firstReply = reply(original, first);
    expect(firstReply.text).toBe("@小禾 " + original.text);
    const switched = reply(firstReply, second);
    expect(switched.text).toBe(firstReply.text);
    expect(ids(switched)).toEqual(["second"]);
    const another = reply(switched, third);
    expect(another.text).toBe("@小林 " + original.text);
    expect(changeDraftReply(another)).toEqual(original);
    expect(changeDraftReply(another, "own").text).toBe(original.text);
  });

  it("keeps a manual mention and its exact spacing when a reply is cancelled", () => {
    const original = { text: "  @小林\n  交接内容 " };
    expect(changeDraftReply(reply(original, third)).text).toBe(original.text);
    const explicit = appendDraftMention(original, first);
    const auto = reply(explicit, second);
    expect(ids(auto)).toEqual(["second", "third", "first"]);
    const next = auto.text + "\n  继续补充";
    const cancelled = changeDraftReply(editDraftText(auto, next, next.length));
    expect(cancelled.text).toBe(explicit.text + "\n  继续补充");
    expect(ids(cancelled)).toEqual(["third", "first"]);
  });

  it("never treats an edited then retyped prefix, or a legacy draft, as disposable", () => {
    const initial = reply({ text: "正文" }, first);
    const edited = editDraftText(initial, "@小何 正文", 3);
    expect(changeDraftReply(edited).text).toBe("@小何 正文");
    const restored = editDraftText(edited, initial.text, 3);
    expect(changeDraftReply(restored).text).toBe(initial.text);
    expect(ids(restored)).toEqual([]);
    const pasted = "@小禾 手动粘贴的新内容";
    const overwritten = editDraftText(initial, pasted, pasted.length, undefined, { start: 0, end: initial.text.length });
    expect(changeDraftReply(overwritten).text).toBe(pasted);
    expect(ids(overwritten)).toEqual([]);
    const changedSeparator = editDraftText(initial, "@小禾\n正文", 4);
    expect(changeDraftReply(changedSeparator).text).toBe("@小禾\n正文");
    expect(changeDraftReply({ text: initial.text, replyToMessageId: "legacy" }).text).toBe(initial.text);
  });
});

describe("Workspace editable source", () => {
  it("compares exact recipients even when trimmed edit text is unchanged", () => {
    const mark = { start: 0, userId: "first", label: "小禾" };
    const original = { text: "@小禾 原文", mentions: [mark] };
    expect(sameEditDraft(original, { text: "  @小禾 原文 ", mentions: [{ ...mark, start: 2 }] })).toBe(true);
    expect(sameEditDraft(original, { text: original.text })).toBe(false);
    expect(sameEditDraft(original, { ...original, mentions: [{ ...mark, userId: "second" }] })).toBe(false);
    expect(sameEditDraft(original, { ...original, text: "@小禾 新正文" })).toBe(false);
  });

  const row: V1Message = {
    id: "m", conversationId: "group", senderId: "me", senderName: "自己", reactions: {},
    plainText: "摘要[文件]", createdAt: "2026-12-11T00:00:00Z",
    attachments: [{ id: "file", fileName: "合同", url: "/file", mimeType: "text/plain", byteSize: 8 }],
    replyToId: "quote",
  };

  it("keeps quoted names inert and requests consent before a recovered forward could notify everyone", () => {
    const restored = recalledMessageDraft({ ...row, forwarded: true, blocks: [
      { type: "mention", ...first }, { type: "text", text: " @ALL 明天" },
    ] });
    expect(restored.text).toBe("@小禾 @ALL 明天");
    expect(unsafeMemberBroadcast(restored, group, "me")).toBe(true);
    expect(ids(restored)).toEqual([]);
    const safe = editDraftText(restored, "@小禾 明天", 4);
    expect(unsafeMemberBroadcast(safe, group, "me")).toBeFalsy();
    expect(ids(safe)).toEqual([]);
  });

  it("starts from raw text, keeps UTF-16 offsets across trimming, and ignores file placeholders", () => {
    const original: V1Message = { ...row, blocks: [
      { type: "text", text: "  🐟 **核对** " }, { type: "mention", ...first },
      { type: "text", text: " " }, { type: "mention", ...second }, { type: "text", text: "  " },
    ] };
    const source = messageDraft(original);
    const prefix = "🐟 **核对** ";
    expect(source).toEqual({ text: prefix + "@小禾 @小禾", replyToMessageId: "quote",
      mentions: [{ ...first, start: prefix.length }, { ...second, start: prefix.length + 4 }] });
    const deletion = editDraftText(source, prefix + "@小禾", prefix.length, undefined,
      { start: prefix.length, end: prefix.length + 4 });
    const shifted = editDraftText(deletion, "  " + deletion.text, 2);
    expect(prepareMessageEdit(original, shifted)).toEqual({ plainText: deletion.text,
      blocks: [{ type: "text", text: prefix }, { type: "mention", ...second }] });
    expect(messageDraft(row).text).toBe("摘要");
    expect(canEditMessageBody({ ...row, plainText: "[文件][文件]" })).toBe(false);
    expect(messageDraft({ ...row, blocks: [{ type: "text", text: "字面量[文件]" }] }).text).toBe("字面量[文件]");
  });

  it("never invents identities, reorders people, or converts pre-existing literal broadcasts into people", () => {
    const origin: V1Message = { ...row, blocks: [
      { type: "mention", userId: "first", label: "所有人" }, { type: "text", text: " @所有人 " },
      { type: "mention", ...second },
    ] };
    const source = messageDraft(origin);
    expect(prepareMessageEdit(origin, source)).toEqual({ plainText: source.text, blocks: origin.blocks });
    expect(prepareMessageEdit(origin, { text: "@小禾 @所有人", mentions: [
      { ...second, start: 0 }, { userId: "first", label: "所有人", start: 4 },
    ] })).toHaveProperty("error");
    expect(prepareMessageEdit(origin, { text: "@小林" })).toEqual({
      plainText: "@小林", blocks: [{ type: "text", text: "@小林" }],
    });
  });
});
