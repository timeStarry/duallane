import type { V1Conversation, V1Message, V1User } from "./store";

export const conversationFilters = [
  { value: "all", label: "全部" },
  { value: "unread", label: "未读" },
  { value: "mentions", label: "@我" },
] as const;

export const conversationKinds = [
  { value: "all", label: "全部类型" },
  { value: "direct", label: "私聊" },
  { value: "group", label: "群聊" },
  { value: "bot", label: "机器人" },
] as const;

export type ConversationKindFilter = (typeof conversationKinds)[number]["value"];
export type ConversationFilter = (typeof conversationFilters)[number]["value"];

// An unloaded or older history window cannot tell us what a literal "[文件]" means.
export function latestAttachmentCount(
  conversation: Pick<V1Conversation, "id" | "lastMessageId" | "lastMessageAt">,
  tail?: Pick<V1Message, "id" | "conversationId" | "createdAt" | "hiddenByCurrentUser" | "recalledAt" | "plainText" | "attachments">,
) {
  if (!tail || tail.conversationId !== conversation.id || tail.hiddenByCurrentUser || tail.recalledAt) return 0;
  const matches = conversation.lastMessageId
    ? conversation.lastMessageId === tail.id
    : conversation.lastMessageAt && conversation.lastMessageAt === tail.createdAt;
  const count = tail.attachments?.length ?? 0;
  return matches && count > 1 && tail.plainText.endsWith("[文件]".repeat(count)) ? count : 0;
}

interface ConversationRow {
  conv: V1Conversation;
  displayTitle: string;
  directPeer?: V1User;
  isBotDirect: boolean;
  isPinned: boolean;
}

interface ConversationListInput {
  conversations: Record<string, V1Conversation>;
  conversationOrder: string[];
  pinnedConversationIds: string[];
  members: Record<string, V1User>;
  currentUserId?: string;
  filter: ConversationFilter;
  kind?: ConversationKindFilter;
  query?: string;
}

// The store maintains activity order. Preserve the user's explicit pin order across replays.
export function conversationRows({
  conversations, conversationOrder, pinnedConversationIds, members, currentUserId, filter, kind = "all", query,
}: ConversationListInput): ConversationRow[] {
  const needle = query?.trim().toLowerCase();
  const pinned = new Set(pinnedConversationIds);
  const rows: ConversationRow[] = [];
  const saved: ConversationRow[] = [];
  for (const id of new Set([...pinned, ...conversationOrder])) {
    const conv = conversations[id];
    if (!conv) continue;
    if (filter === "unread" && !conv.unreadCount) continue;
    if (filter === "mentions" && !conv.mentionCount) continue;
    if (kind === "group" && conv.kind !== "group") continue;
    const peerId = conv.kind === "direct" ? conv.memberIds.find((uid) => uid !== currentUserId) : undefined;
    const directPeer = peerId ? members[peerId] : undefined;
    const isBotDirect = Boolean(peerId && (
      directPeer?.role === "bot" || peerId.startsWith("usr_bot_") || peerId.startsWith("usr_system_")
    ));
    if (kind === "bot" && !isBotDirect) continue;
    if (kind === "direct" && (conv.kind !== "direct" || isBotDirect)) continue;
    const displayTitle = directPeer?.displayName || conv.title;
    if (needle && ![displayTitle, conv.title, directPeer?.remark, directPeer?.nickname, directPeer?.handle]
      .some((value) => value?.toLowerCase().includes(needle))) continue;
    const isSaved = conv.kind === "saved";
    (isSaved ? saved : rows).push({ conv, displayTitle, directPeer, isBotDirect, isPinned: !isSaved && pinned.has(id) });
  }
  return saved.concat(rows);
}
