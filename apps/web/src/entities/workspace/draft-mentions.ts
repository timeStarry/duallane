import type { DraftMention, WorkspaceDraft } from "@/shared/lib/draft-db";
import type { MessageEditBlock } from "@/shared/lib/api-v1";
import type { V1Conversation, V1Message, V1MessageBlock, V1User } from "./store";

type Recipient = Pick<DraftMention, "userId" | "label">;

export const BROADCAST_WARNING = "这处提及会通知所有人，请删除或重新选择成员";
const reservedRecipient = (item: Recipient) => item.userId !== "all" && /^(?:all|所有人)$/i.test(item.label);

function intact(text: string, mention: DraftMention): boolean {
  return Number.isInteger(mention?.start) && mention.start >= 0 &&
    typeof mention.userId === "string" && (!!mention.userId || mention.needsConfirmation === true) &&
    typeof mention.label === "string" && !!mention.label &&
    text.startsWith(`@${mention.label}`, mention.start);
}

function withMentions(text: string, replyToMessageId: string | undefined, mentions: DraftMention[], explicitMentionsOnly?: true): WorkspaceDraft {
  return { text, replyToMessageId, ...(mentions.length && { mentions }), ...(explicitMentionsOnly && { explicitMentionsOnly }) };
}

function trimDraft(draft: WorkspaceDraft): WorkspaceDraft {
  const leading = draft.text.length - draft.text.trimStart().length;
  return withMentions(draft.text.trim(), draft.replyToMessageId,
    (draft.mentions ?? []).map((item) => ({ ...item, start: item.start - leading })));
}

// plainText is a search preview. It can have Markdown removed, whitespace
// collapsed and file placeholders added by the server.
export function messageDraft(message: V1Message): WorkspaceDraft {
  const mentions: DraftMention[] = [];
  let text = "";
  if (message.blocks?.length) {
    for (const block of message.blocks) {
      if (block.type === "text") text += block.text;
      if (block.type === "link") text += block.label && block.label !== block.url ? "[" + block.label + "](" + block.url + ")" : block.url;
      if (block.type === "mention") {
        mentions.push({ start: text.length, userId: block.userId, label: block.label });
        text += "@" + block.label;
      }
    }
  } else {
    text = message.plainText.trim();
    if (message.attachments?.length) text = text.replace(/(?:\[文件\]\s*)+$/u, "");
    if (/^(?:\[文件\]|\[表情\])$|^\[表情(?:包|合集)\]/u.test(text)) text = "";
  }
  return trimDraft({ text, mentions, replyToMessageId: message.replyToId });
}

// Removing a selected recipient can leave the visible characters unchanged.
export function sameEditDraft(original: WorkspaceDraft, draft: WorkspaceDraft): boolean {
  const next = trimDraft(draft);
  const before = original.mentions ?? [];
  const after = next.mentions ?? [];
  return original.text === next.text && before.length === after.length &&
    before.every((mark, i) => mark.start === after[i].start && mark.userId === after[i].userId && mark.label === after[i].label);
}

export function recalledMessageDraft(message: V1Message): WorkspaceDraft {
  const source = messageDraft(message);
  if (!message.forwarded) return source;
  // The copied words were never addressed to members of this room.
  const mentions = Array.from(source.text.matchAll(/(?:^|\s)@(all|所有人)(?=$|[\s,.!?，。！？])/gi), (match) => ({
    start: match.index + match[0].indexOf("@"), label: match[1], userId: "", needsConfirmation: true as const,
  }));
  return withMentions(source.text, undefined, mentions, true);
}

export function canEditMessageBody(message: V1Message): boolean {
  if (message.card || message.blocks?.some((block) => block.type === "emoji" || block.type === "emote_collection")) return false;
  return message.blocks?.length ? message.blocks.some((block) => block.type !== "text" || !!block.text.trim())
    : Boolean(messageDraft(message).text);
}

function broadcastCount(blocks: V1MessageBlock[]): number {
  return blocks.reduce((count, block) => block.type !== "text" ? count :
    count + (block.text.match(/(?:^|\s)@(?:all|所有人)(?=$|[\s,.!?，。！？])/gi)?.length ?? 0), 0);
}

// Editing can only keep or delete original recipients. In particular a typed
// @name must never be resolved to a new recipient by the normal send parser.
export function prepareMessageEdit(message: V1Message, draft: WorkspaceDraft):
  { plainText: string; blocks?: MessageEditBlock[] } | { error: string } {
  const { text, mentions = [] } = trimDraft(draft);
  const original = (message.blocks ?? []).filter((block) => block.type === "mention");
  const blocks: MessageEditBlock[] = [];
  let cursor = 0;
  let index = 0;
  for (const mark of mentions) {
    if (mark.needsConfirmation) {
      if (isBroadcastToken(text, mark)) return { error: BROADCAST_WARNING };
      continue;
    }
    while (index < original.length && (original[index].userId !== mark.userId || original[index].label !== mark.label)) index++;
    if (index === original.length || mark.start < cursor || !text.startsWith("@" + mark.label, mark.start)) {
      return { error: "提及对象已变化，请核对原消息后重新编辑" };
    }
    if (cursor < mark.start) blocks.push({ type: "text", text: text.slice(cursor, mark.start) });
    blocks.push({ type: "mention", userId: mark.userId, label: mark.label });
    cursor = mark.start + mark.label.length + 1;
    index++;
  }
  if (!original.length) return { plainText: text };
  if (cursor < text.length) blocks.push({ type: "text", text: text.slice(cursor) });
  if (original.some(reservedRecipient) && broadcastCount(blocks) > broadcastCount(message.blocks ?? [])) {
    return { error: BROADCAST_WARNING };
  }
  return { plainText: text, blocks };
}

function isBroadcastToken(text: string, item: DraftMention): boolean {
  const after = text[item.start + item.label.length + 1];
  return reservedRecipient(item) && intact(text, item) && (!after || /[\s,.!?，。！？]/u.test(after));
}

export function unsafeMemberBroadcast(draft: WorkspaceDraft | undefined, conv: V1Conversation | undefined, currentUserId?: string) {
  return conv?.kind === "group" && draft?.mentions?.some((item) => isBroadcastToken(draft.text, item) &&
    (item.needsConfirmation || item.userId === currentUserId || !conv.memberIds.includes(item.userId)));
}

export function editDraftText(
  previous: WorkspaceDraft | undefined,
  text: string,
  cursor: number,
  chosen?: DraftMention,
  replaced?: { start: number; end: number },
): WorkspaceDraft {
  const before = previous?.text ?? "";
  const mentions: DraftMention[] = [];
  if (previous?.mentions?.length) {
    // Anchor the edit at the new caret. Deleting either of two identical labels
    // leaves the same string, but the surviving recipient is different.
    const oldEnd = cursor + before.length - text.length;
    const anchored = oldEnd >= 0 && before.slice(oldEnd) === text.slice(cursor);
    let start = 0;
    let lost: DraftMention | undefined;
    if (anchored) {
      // Pasting over a selection can reproduce the same visible prefix. It is
      // now handwritten even if the pasted name equals the deleted one.
      const limit = replaced?.end === oldEnd ? replaced.start : Math.min(oldEnd, cursor);
      while (start < limit && before[start] === text[start]) start++;
      for (const item of previous.mentions) {
        if (!intact(before, item)) continue;
        const end = item.start + 1 + item.label.length;
        if (item.start < oldEnd && end > start) {
          if (reservedRecipient(item)) lost = item;
          continue;
        }
        const offset = item.start >= oldEnd ? item.start + cursor - oldEnd : item.start;
        if (offset === chosen?.start) continue;
        const retained: DraftMention = { start: offset, userId: item.userId, label: item.label };
        if (item.autoReply && item.start === 0 && start > end) retained.autoReply = true;
        const newEnd = offset + item.label.length + 1;
        if (!boundary(text[newEnd]) && before[end] !== text[newEnd]) {
          if (!reservedRecipient(item)) continue;
          retained.needsConfirmation = true;
        }
        if (item.needsConfirmation) retained.needsConfirmation = true;
        if (intact(text, retained)) mentions.push(retained);
      }
    } else {
      lost = previous.mentions.find(reservedRecipient);
    }
    // A paste over a personal @all can leave the exact same visible token.
    // Keep only a warning for the replaced range, never a sendable recipient.
    if (lost) {
      for (const match of text.matchAll(/@(all|所有人)/gi)) {
        if (match.index === chosen?.start || (anchored && (match.index >= cursor || match.index + match[0].length <= start))) continue;
        if (mentions.some((item) => item.start === match.index)) continue;
        mentions.push({ start: match.index, label: match[1], userId: lost.userId, needsConfirmation: true });
      }
    }
  }
  if (chosen && chosen.userId !== "all" && intact(text, chosen)) mentions.push(chosen);
  return withMentions(text, previous?.replyToMessageId, mentions, previous ? previous.explicitMentionsOnly : true);
}

export function appendDraftMention(previous: WorkspaceDraft | undefined, recipient: Recipient): WorkspaceDraft {
  const text = previous?.text ?? "";
  const prefix = text && !/\s$/u.test(text) ? text + " " : text;
  const label = recipient.label.replace(/^@+/, "").trim();
  if (!label) return previous ?? { text };
  const next = `${prefix}@${label} `;
  return editDraftText(previous, next, next.length, { start: prefix.length, userId: recipient.userId, label });
}

export function changeDraftReply(
  previous: WorkspaceDraft | undefined,
  replyToMessageId?: string,
  recipient?: Recipient,
  conversation?: V1Conversation,
  members: Record<string, V1User> = {},
  currentUserId?: string,
): WorkspaceDraft {
  const text = previous?.text ?? "";
  const mentions = (previous?.mentions ?? []).filter((item) => intact(text, item));
  const auto = previous?.replyToMessageId && mentions.find((item) =>
    item.autoReply && item.start === 0 && text.startsWith(`@${item.label} `));
  const removed = auto ? auto.label.length + 2 : 0;
  const body = text.slice(removed);
  const kept = mentions.filter((item) => item.start >= removed)
    .map((item) => ({ ...item, start: item.start - removed }));
  const label = recipient?.label.replace(/^@+/, "").trim();
  const explicitMentionsOnly = previous ? previous.explicitMentionsOnly : true;
  // A matching literal name can suppress a duplicate prefix. This check does
  // not add a person to the draft or change the recipient rules on send.
  if (!replyToMessageId || !recipient || !label || conversation?.kind !== "group" ||
      recipient.userId === currentUserId || !conversation.memberIds.includes(recipient.userId) ||
      buildTextAndMentionBlocks(body, conversation, members, currentUserId, kept)
        .some((block) => block.type === "mention" && block.userId === recipient.userId)) {
    return withMentions(body, replyToMessageId, kept, explicitMentionsOnly);
  }
  const prefix = `@${label} `;
  return withMentions(prefix + body, replyToMessageId, [
    { start: 0, userId: recipient.userId, label, autoReply: true },
    ...kept.map((item) => ({ ...item, start: item.start + prefix.length })),
  ], explicitMentionsOnly);
}

function boundary(ch: string | undefined): boolean {
  return !ch || /[\s,.;:!?，。；：！？、)）\]】]/u.test(ch);
}

export function buildTextAndMentionBlocks(
  text: string,
  conv: V1Conversation | undefined,
  members: Record<string, V1User>,
  currentUserId?: string,
  mentions: DraftMention[] = [],
  explicitMentionsOnly = false,
): V1MessageBlock[] {
  if (!text) return [];
  if (!text.includes("@")) return [{ type: "text", text }];
  const ids = new Set(conv?.memberIds);
  const unique = new Map<string, string | null>();
  for (const id of explicitMentionsOnly ? [] : ids) {
    const label = members[id]?.displayName?.trim();
    if (label && !/^(?:all|所有人)$/i.test(label)) unique.set(label, unique.has(label) ? null : id);
  }
  const labels = [...unique.keys()].sort((a, b) => b.length - a.length);
  const chosen = new Map(mentions.filter((item) => intact(text, item)).map((item) => [item.start, item]));
  const blocks: V1MessageBlock[] = [];
  let textStart = 0;
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    const picked = chosen.get(at);
    if (!picked && at > 0 && !/\s/u.test(text[at - 1]!)) continue;
    const label = picked?.label ?? labels.find((name) =>
      text.startsWith(name, at + 1) && boundary(text[at + 1 + name.length]));
    if (!label) continue;
    // Never redirect a previously selected member to a namesake after a rename
    // or membership change. The server still validates recipient visibility.
    const userId = picked ? picked.userId : unique.get(label);
    if (!picked?.needsConfirmation && userId && userId !== currentUserId && userId !== "all" && ids.has(userId)) {
      if (at > textStart) blocks.push({ type: "text", text: text.slice(textStart, at) });
      blocks.push({ type: "mention", userId, label });
      textStart = at + 1 + label.length;
    }
    at += label.length;
  }
  if (textStart < text.length) blocks.push({ type: "text", text: text.slice(textStart) });
  return blocks;
}
