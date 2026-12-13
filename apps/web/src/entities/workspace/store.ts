import { create } from "zustand";
import { compareEditRevision, withNewerEdit } from "./message-revisions";
import { projectRecall, protectSummary, recallMatchesSummary, redactRecalled, sourceRecalled, type MessageRecalls } from "./message-recalls";
import { createPinWrites, visiblePreferences } from "./pin-writes";
import {
  BROADCAST_WARNING, buildTextAndMentionBlocks, canEditMessageBody, messageDraft, prepareMessageEdit, recalledMessageDraft, unsafeMemberBroadcast,
} from "./draft-mentions";
import { confirmWorkspaceReconnect } from "@/shared/lib/workspace-session";
import { addHistoryPage, insertReceivedMessage, reconcileLatest, reconcileSnapshot, withPendingRows, type HistoryTarget } from "./history-window";
import type { DualLaneCardKitDocument } from "@duallane/protocol";
import { readWorkspaceCardReferences, type WorkspaceCardReference } from "@/shared/lib/workspace-cards";
import {
  ApiClientError,
  apiV1,
  type ConversationNotificationLevel,
  type DevInviteProfileInput,
  type EmoteCollectionShareSummaryDTO,
  type SystemAnnouncementDTO,
  type ThreadViewResponse,
} from "@/shared/lib/api-v1";
import { emotePacks } from "@/emotes";
import { discardUnavailableMedia, useLaneStore } from "@/entities/lane/store";
import { useEmoteStore } from "@/entities/emote/store";
import { useDisplayPrefsStore } from "@/shared/lib/display-prefs";
import { buildDevPreviewFixture } from "./demo-fixture";
import {
  isReadAnchor, readConversationUnread, remainingLiveIds, unreadMessage, unreadProjection, type ConversationUnread,
} from "./unread";
import { isPreviewableImageMimeType } from "@/workspace-image-files";
import { mergeWorkspaceMessageWindow } from "@/workspace-conversation-state";
import {
  forgetWorkspaceConversation,
  loadWorkspaceDrafts,
  loadWorkspaceScrolls,
  saveWorkspaceDraft,
  saveWorkspaceScroll,
  setWorkspaceSyncCursor,
  type DraftMention,
  type WorkspaceDraft,
} from "@/shared/lib/draft-db";
import {
  buildP2PShareUrl,
  connectP2PRoomTransport,
  createRemoteP2PRoom,
  createSafeP2PBlobUrl,
  deriveAesKey,
  generateRoomKeyString,
  InvalidRoomKey,
  P2P_MAX_FILE_BYTES,
  scrubP2PRoomFromUrl,
  type P2PChatMessage,
  type P2PRoomSession,
  type P2PRoomTransport,
} from "@/shared/lib/p2p-lane";

export interface V1User {
  id: string;
  displayName: string;
  nickname?: string;
  remark?: string;
  handle?: string;
  role: "owner" | "admin" | "member" | "bot";
  avatarUrl?: string;
  avatarColor?: string;
  description?: string;
  bio?: string;
  statusText?: string;
  online?: boolean;
  botOnline?: boolean;
  /** Configured Bot ID; omitted for humans, system Bots, and unauthorized viewers. */
  botId?: string;
  searchDiscoverable?: boolean;
}

export interface TypingIndicatorEntry {
  userId: string;
  displayName: string;
  kind: "human" | "bot";
  state: "typing" | "thinking";
  expiresAt: number;
}

export interface RecalledDraftEntry {
  text: string;
  replyToId?: string;
  mentions?: DraftMention[];
}

export const MESSAGE_EDIT_CONFLICT = "消息已在其他设备更改，修改已保留，请核对后重试";

interface MessageEditContext {
  target: V1Message;
  mentions?: DraftMention[];
  onError?: (message: string) => void;
}

export interface V1MessageAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  url: string;
  downloadUrl?: string;
  width?: number;
  height?: number;
  thumbHash?: string;
  sourceMessageId?: string;
}

export type V1MessageBlock =
  | { type: "text"; text: string }
  | { type: "mention"; userId: string; label: string }
  | { type: "link"; url: string; label?: string }
  | { type: "emoji"; shortcode: string }
  | {
      type: "emote_collection";
      shareId: string;
      share?: EmoteCollectionShareSummaryDTO;
    };

export interface V1Message {
  id: string;
  forwarded?: boolean;
  clientMessageId?: string;
  conversationId: string;
  kind?: "user" | "bot" | "system";
  senderId: string;
  senderName: string;
  senderAvatarUrl?: string;
  plainText: string;
  blocks?: V1MessageBlock[];
  replyToId?: string;
  topicId?: string;
  threadRootId?: string;
  alsoSendToChannel?: boolean;
  threadTitle?: string;
  threadReplyCount?: number;
  threadLastRepliedAt?: string;
  threadPreviewReplies?: Array<{
    id: string;
    authorId: string;
    authorName: string;
    plainText: string;
    createdAt: string;
  }>;
  editedAt?: string;
  editedLocally?: boolean;
  recalledAt?: string;
  hiddenByCurrentUser?: boolean;
  creationSeq?: number;
  createdAt: string;
  status?: "sending" | "sent" | "read" | "failed";
  reactions: Record<string, { count: number; reactedByMe: boolean; users?: string[] }>;
  attachments?: V1MessageAttachment[];
  card?: DualLaneCardKitDocument;
  cardReferences?: WorkspaceCardReference[];
}

export interface V1Conversation {
  id: string;
  kind: "saved" | "direct" | "group";
  title: string;
  avatarUrl?: string;
  avatarEmoji?: string;
  unreadCount: number;
  firstUnreadMessageId?: string | null;
  lastReadMessageId?: string | null;
  lastReadSeq?: number;
  mentionCount: number;
  pinnedMessageIds: string[];
  memberIds: string[];
  lastMessageId?: string;
  lastMessageText?: string;
  lastMessageAt?: string;
  lastMessageSenderId?: string;
  lastMessageSenderName?: string;
  notificationLevel?: ConversationNotificationLevel;
  peerLastReadAt?: string;
  myGroupRole?: string;
  capabilities?: {
    canEditGroup: boolean;
    canInviteMembers: boolean;
    canRemoveMembers: boolean;
    canPin: boolean;
  };
}

export type DraftEntry = WorkspaceDraft;
export { buildTextAndMentionBlocks };

export type WorkspaceAvailability = "checking" | "ready" | "disabled" | "unreachable";

interface WorkspaceState {
  sessionEpoch: number;
  isPreviewMode: boolean;
  authStatus: "checking" | "unauthenticated" | "authenticated";
  workspaceAvailability: WorkspaceAvailability;
  workspaceStatusMessage: string | null;
  logoutWarning: "unconfirmed" | "retrying" | "accountChanged" | null;
  connectionStatus: "connected" | "reconnecting" | "offline";
  currentUser: V1User | null;
  boundEmail: string;
  systemAnnouncement: SystemAnnouncementDTO | null;
  dismissedAnnouncementKey: string | null;
  quotaUsedBytes: number;
  quotaLimitBytes: number;

  conversations: Record<string, V1Conversation>;
  conversationOrder: string[];
  pinnedConversationIds: string[];
  userPreferences: Record<string, unknown>;
  messagesByConv: Record<string, V1Message[]>;
  cardRevisions: Record<string, number>;
  members: Record<string, V1User>;
  activeConversationId: string | null;
  conversationEntry: (ConversationUnread & {
    conversationId: string;
    revision: number;
    history: "loading" | "ready" | "failed";
    incomingAtEntry: readonly string[];
    lastMessageAt?: string;
  }) | null;
  liveIncomingIdsByConv: Record<string, readonly string[]>;
  highlightedMessageId: string | null;
  historyTarget: HistoryTarget | null;
  historyGapsByConv: Record<string, readonly string[]>;
  threadsByRootId: Record<string, ThreadViewResponse>;
  recalledMessageIds: MessageRecalls;

  drafts: Record<string, DraftEntry>;
  scrollTops: Record<string, number>;
  typingByConv: Record<string, TypingIndicatorEntry[]>;
  recalledDrafts: Record<string, RecalledDraftEntry>;

  // P2P Direct Lane (Strict RAM-only!)
  p2pSessionEpoch: number;
  p2pRoom: P2PRoomSession | null;
  pendingP2PInvite: (() => void) | null;
  cancelP2PInvite: () => void;
  p2pAesKey: CryptoKey | null;
  p2pMessages: P2PChatMessage[];
  p2pDraft: string;

  bootstrapWorkspace: () => Promise<void>;
  acceptInviteAndBootstrap: (inviteCode: string, profile?: DevInviteProfileInput) => Promise<void>;
  logout: () => Promise<void>;
  invalidateWorkspaceSession: (offline: boolean, accountChanged?: boolean) => void;
  retryLogout: () => Promise<void>;
  dismissLogoutWarning: () => void;
  selectConversation: (conversationId: string) => void;
  loadConversationMessages: (conversationId: string, keepPosition?: boolean) => Promise<void>;
  loadOlderMessages: (conversationId: string) => Promise<number>;
  loadHistoryGap: (conversationId: string, after: string) => Promise<boolean>;
  dismissHistoryTarget: () => void;
  hasMoreBeforeByConv: Record<string, boolean>;
  loadingOlderByConv: Record<string, boolean>;
  markVisibleConversationRead: (conversationId: string, messageId: string, retry?: boolean) => Promise<void>;
  jumpToMessage: (conversationId: string, messageId: string) => void;
  clearHighlightedMessage: () => void;
  setDraft: (conversationId: string, value: string | DraftEntry, replyToMessageId?: string) => void;
  setScrollTop: (conversationId: string, scrollTop: number) => void;

  sendWorkspaceMessage: (
    conversationId: string,
    text: string,
    replyToId?: string,
    attachments?: V1MessageAttachment[],
    mentions?: DraftMention[],
    explicitMentionsOnly?: true
  ) => Promise<void>;
  sendCustomSticker: (
    conversationId: string,
    customEmoteId: string,
    replyToId?: string
  ) => Promise<void>;
  sendStickerPackShare: (
    conversationId: string,
    share: EmoteCollectionShareSummaryDTO
  ) => Promise<boolean>;
  retryWorkspaceMessage: (conversationId: string, messageId: string) => Promise<void>;
  editWorkspaceMessage: (conversationId: string, messageId: string, newText: string, context?: MessageEditContext) => Promise<boolean>;
  reviewWorkspaceEdit: (opened: V1Message) => Promise<V1Message | undefined>;
  recallWorkspaceMessage: (conversationId: string, messageId: string) => Promise<void>;
  toggleReaction: (conversationId: string, messageId: string, emoji: string) => Promise<void>;
  togglePinMessage: (conversationId: string, messageId: string) => Promise<void>;
  togglePinConversation: (conversationId: string) => Promise<void>;
  updateUserPreferences: (patch: Record<string, unknown>) => Promise<boolean>;
  createGroup: (title: string, memberIds: string[], avatar?: string) => Promise<string | null>;
  updateGroupProfile: (
    conversationId: string,
    patch: { title?: string; avatar?: string | null }
  ) => Promise<void>;
  uploadGroupAvatar: (conversationId: string, file: File) => Promise<void>;
  inviteGroupMembers: (conversationId: string, userIds: string[]) => Promise<void>;
  removeGroupMember: (conversationId: string, userId: string) => Promise<void>;
  leaveGroup: (conversationId: string) => Promise<void>;
  applyRealtimeEvent: (eventObj: Record<string, unknown>) => void;
  forwardMessage: (messageIds: string[], targetConversationId: string) => Promise<void>;
  loadThread: (rootMessageId: string, signal?: AbortSignal, conversationId?: string) => Promise<void>;
  sendThreadReply: (rootMessageId: string, text: string, alsoSendToChannel: boolean) => Promise<void>;
  triggerCardAction: (cardId: string, actionId: string, payload?: Record<string, unknown>) => Promise<void>;
  patchMemberLocal: (userId: string, patch: Partial<V1User>) => void;
  updateMyProfile: (patch: {
    nickname?: string;
    searchDiscoverable?: boolean;
  }) => Promise<void>;
  uploadMyAvatar: (file: File) => Promise<void>;
  deleteMyAvatar: () => Promise<void>;
  setMemberRemark: (userId: string, remark: string) => Promise<void>;
  setConversationNotificationLevel: (
    conversationId: string,
    level: ConversationNotificationLevel
  ) => Promise<void>;
  dismissSystemAnnouncement: () => Promise<void>;
  setBoundEmailLocal: (email: string) => void;

  createP2PRoom: () => Promise<string>;
  joinP2PRoom: (roomId: string, keyStr: string) => Promise<void>;
  leaveP2PRoom: () => void;
  setP2PDraft: (text: string) => void;
  sendP2PMessage: (text: string, replyToId?: string) => Promise<void>;
  sendP2PFile: (file: File, caption?: string) => Promise<void>;
}

let activeP2PTransport: P2PRoomTransport | null = null;
const queuedP2PFileBytes = new Map<
  string,
  { fileName: string; mimeType: string; bytes: Uint8Array; caption?: string }
>();
let activeWorkspaceSocket: WebSocket | null = null;
let workspaceReconnect: {
  controller: AbortController;
  refreshIfBehind: (head: number, missedConversation: boolean) => Promise<void> | undefined;
  trackSnapshot: () => (() => void) | undefined;
} | undefined;

function teardownWorkspaceSocket() {
  workspaceReconnect?.controller.abort();
  workspaceReconnect = undefined;
  if (activeWorkspaceSocket) {
    const ws = activeWorkspaceSocket;
    activeWorkspaceSocket = null;
    try {
      ws.close(1000, "teardown");
    } catch {
      // Ignore close errors
    }
  }
}

function teardownP2PTransport() {
  if (activeP2PTransport) {
    const t = activeP2PTransport;
    activeP2PTransport = null;
    t.close();
  }
}

const unicodeToEmoteKey = new Map<string, string>();
const emoteTokenToPreviewLabel = new Map<string, string>();
for (const pack of emotePacks) {
  for (const item of pack.items) {
    if (item.kind === "unicode" && item.value) {
      if (pack.id === "emoji") {
        unicodeToEmoteKey.set(item.value, `emoji:${item.id}`);
      }
      emoteTokenToPreviewLabel.set(`[${pack.id}:${item.id}]`, item.value);
    } else if (item.kind === "image") {
      const labelToken = `[${item.label}]`;
      emoteTokenToPreviewLabel.set(item.token, labelToken);
      emoteTokenToPreviewLabel.set(`[${pack.id}:${item.id}]`, labelToken);
      for (const alias of item.aliases ?? []) {
        emoteTokenToPreviewLabel.set(`[${pack.id}:${alias}]`, labelToken);
      }
    }
  }
}

export function normalizeReactionEmoteKey(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (trimmed.includes(":")) return trimmed;
  return unicodeToEmoteKey.get(trimmed) || trimmed;
}

export function formatConversationPreviewText(rawText?: string): string {
  if (!rawText) return "";
  const sanitizedMentions = rawText.replace(/@__duallane_[A-Za-z0-9_-]+/g, "@Bot");
  const replacedEmotes = sanitizedMentions
    .replace(/\[custom:[^\]]+\]/gi, "[贴纸]")
    .replace(/\[([a-z0-9_-]+):([^\]\s:]+)\]/gi, (full) => {
      return emoteTokenToPreviewLabel.get(full) || full;
    });
  return replacedEmotes.replace(/\s*\n+\s*/g, " ").trim();
}

export function computeGlobalAlertUnreadCount(
  conversations: Record<string, V1Conversation>
): number {
  return Object.values(conversations).reduce((sum, conv) => {
    if (conv.notificationLevel === "muted") {
      return sum;
    }
    if (conv.notificationLevel === "mentions") {
      return sum + Math.max(0, conv.mentionCount || 0);
    }
    return sum + Math.max(0, conv.unreadCount || 0);
  }, 0);
}

function messageMentionsCurrentUser(
  message: Pick<V1Message, "blocks" | "plainText" | "forwarded">,
  currentUserId: string | undefined,
  group: boolean
): boolean {
  if (message.forwarded) return false;
  // A public display name (even “所有人”) is not a broadcast. Only legacy
  // records without content blocks use the flattened preview for this check.
  const broadcast = /(^|\s)@(all|所有人)(?=$|[\s,.!?，。！？])/i;
  if (!message.blocks?.length) return group && broadcast.test(message.plainText || "");
  return message.blocks.some((block) => {
    if (block.type === "mention") {
      return (!!currentUserId && block.userId === currentUserId) || (group && block.userId === "all");
    }
    return group && block.type === "text" && broadcast.test(block.text);
  });
}

function parseNotificationLevel(raw: unknown): ConversationNotificationLevel | undefined {
  if (raw === "all" || raw === "mentions" || raw === "muted") {
    return raw;
  }
  return undefined;
}

function sanitizePublicMemberLabel(raw: string, fallback = "Bot"): string {
  const cleaned = raw.trim().replace(/^@/, "");
  if (!cleaned) return fallback;
  if (cleaned.startsWith("__duallane_")) return fallback;
  return cleaned;
}

function mapRawBlocks(rawContent: unknown): V1MessageBlock[] | undefined {
  if (!rawContent || typeof rawContent !== "object") return undefined;
  const blocksRaw = (rawContent as Record<string, unknown>).blocks;
  if (!Array.isArray(blocksRaw) || blocksRaw.length === 0) return undefined;
  const out: V1MessageBlock[] = [];
  for (const b of blocksRaw as Array<Record<string, unknown>>) {
    const t = String(b.type || "");
    if (t === "text" && typeof b.text === "string") {
      out.push({ type: "text", text: b.text });
    } else if (t === "mention" && b.userId) {
      const uid = String(b.userId);
      // The renderer resolves current names separately. Only the original
      // label and user ID identify the stored block for a later edit.
      out.push({
        type: "mention",
        userId: uid,
        label: String(b.label || uid),
      });
    } else if (t === "link" && b.url) {
      out.push({
        type: "link",
        url: String(b.url),
        label: b.label ? String(b.label) : undefined,
      });
    } else if (t === "emoji" && b.shortcode) {
      out.push({ type: "emoji", shortcode: String(b.shortcode) });
    } else if (t === "emote_collection" && b.shareId) {
      out.push({
        type: "emote_collection",
        shareId: String(b.shareId),
        share:
          b.share && typeof b.share === "object"
            ? (b.share as EmoteCollectionShareSummaryDTO)
            : undefined,
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function sanitizePlainTextMentions(
  rawPlain: string,
  blocks: V1MessageBlock[] | undefined,
  members?: Record<string, V1User>
): string {
  if (!rawPlain || !rawPlain.includes("@__duallane_")) return rawPlain;
  let result = rawPlain;
  if (blocks) {
    for (const b of blocks) {
      if (b.type === "mention") {
        const cleanName = members?.[b.userId]?.displayName || b.label;
        if (cleanName && !cleanName.startsWith("__duallane_")) {
          result = result.replace(/@__duallane_[A-Za-z0-9_-]+/, `@${cleanName}`);
        }
      }
    }
  }
  return result.replace(/@__duallane_[A-Za-z0-9_-]+/g, "@Bot");
}

function mapRawReactions(raw: unknown): Record<string, { count: number; reactedByMe: boolean; users?: string[] }> {
  const out: Record<string, { count: number; reactedByMe: boolean; users?: string[] }> = {};
  if (!Array.isArray(raw)) return out;
  for (const item of raw as Array<Record<string, unknown>>) {
    const key = String(item.emoteKey || item.emoji || item.key || "");
    if (!key) continue;
    const count = Number(item.count || 0);
    if (count > 0) {
      const users = Array.isArray(item.users)
        ? item.users.map(String).filter(Boolean)
        : undefined;
      out[key] = {
        count,
        reactedByMe: Boolean(item.reactedByCurrentUser ?? item.reactedByMe),
        ...(users && users.length > 0 ? { users } : {}),
      };
    }
  }
  return out;
}

function mapRawAttachments(
  raw: unknown,
  fallbackMessageId?: string
): V1MessageAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return (raw as Array<Record<string, unknown>>).map((a) => {
    const id = String(a.id || "");
    const mimeType = String(a.mimeType || "application/octet-stream");
    const defaultDownloadUrl = id
      ? `/api/workspace/files/${encodeURIComponent(id)}/download`
      : "";
    const defaultPreviewUrl =
      id && isPreviewableImageMimeType(mimeType)
        ? `/api/workspace/files/${encodeURIComponent(id)}/preview`
        : defaultDownloadUrl;
    const downloadUrl = String(a.downloadUrl || a.url || defaultDownloadUrl);
    const url = String(a.previewUrl || a.url || a.downloadUrl || defaultPreviewUrl);
    return {
      id,
      fileName: String(a.fileName || a.name || "附件"),
      mimeType,
      byteSize: Number(a.byteSize || a.size || 0),
      url,
      downloadUrl,
      width: typeof a.width === "number" ? a.width : undefined,
      height: typeof a.height === "number" ? a.height : undefined,
      thumbHash: typeof a.thumbHash === "string" ? a.thumbHash : undefined,
      sourceMessageId: a.sourceMessageId ? String(a.sourceMessageId) : fallbackMessageId,
    };
  });
}

export function computeOwnMessageStatus(
  convKind: V1Conversation["kind"] | undefined,
  peerLastReadAt: string | undefined,
  createdAt: string
): "sent" | "read" {
  if (convKind === "saved") return "read";
  if (peerLastReadAt) {
    const msgMs = Date.parse(createdAt);
    const peerMs = Date.parse(peerLastReadAt);
    if (Number.isFinite(msgMs) && Number.isFinite(peerMs) && msgMs <= peerMs) {
      return "read";
    }
  }
  return "sent";
}

function mapRawMessage(
  conversationId: string,
  m: Record<string, unknown>,
  members: Record<string, V1User>,
  statusContext?: {
    currentUserId?: string;
    convKind?: V1Conversation["kind"];
    peerLastReadAt?: string;
  }
): V1Message {
  const authorObj = (m.author && typeof m.author === "object" ? m.author : {}) as Record<
    string,
    unknown
  >;
  const rawKind = typeof m.kind === "string" ? m.kind : undefined;
  const kind: V1Message["kind"] =
    rawKind === "system" ? "system" : rawKind === "bot" ? "bot" : "user";
  const senderId = String(m.authorId || m.senderId || authorObj.id || "");
  const id = String(m.id || "");
  const createdAt = String(m.createdAt || new Date().toISOString());
  const recalledAt =
    typeof m.recalledAt === "string" && m.recalledAt.trim() ? m.recalledAt.trim() : undefined;
  const isOwn = Boolean(statusContext?.currentUserId && senderId === statusContext.currentUserId);
  const resolvedStatus: V1Message["status"] = isOwn
    ? computeOwnMessageStatus(statusContext?.convKind, statusContext?.peerLastReadAt, createdAt)
    : "read";
  const rawAvatar =
    typeof m.authorAvatarUrl === "string" && m.authorAvatarUrl.trim()
      ? m.authorAvatarUrl.trim()
      : typeof authorObj.avatarUrl === "string" && authorObj.avatarUrl.trim()
      ? authorObj.avatarUrl.trim()
      : typeof m.senderAvatarUrl === "string" && m.senderAvatarUrl.trim()
      ? m.senderAvatarUrl.trim()
      : undefined;
  const mappedBlocks = recalledAt ? [] : mapRawBlocks(m.content);
  const rawPlain = String(m.plainText || m.text || "");
  return {
    id,
    clientMessageId: m.clientMessageId ? String(m.clientMessageId) : undefined,
    ...(m.forwarded === true && !recalledAt && { forwarded: true }),
    conversationId,
    kind,
    senderId,
    senderName:
      members[senderId]?.displayName ||
      sanitizePublicMemberLabel(
        String(
          m.authorRemark ||
            m.authorNickname ||
            m.authorName ||
            m.authorDisplayName ||
            authorObj.displayName ||
            m.senderName ||
            ""
        ),
        kind === "system" ? "系统通知" : kind === "bot" ? "Bot" : "成员"
      ),
    senderAvatarUrl: members[senderId]?.avatarUrl || rawAvatar,
    plainText: recalledAt ? "消息已撤回" : sanitizePlainTextMentions(rawPlain, mappedBlocks, members),
    blocks: mappedBlocks,
    replyToId: recalledAt
      ? undefined
      : m.replyToMessageId
      ? String(m.replyToMessageId)
      : m.replyToId
      ? String(m.replyToId)
      : undefined,
    topicId: m.topicId ? String(m.topicId) : undefined,
    threadRootId: m.threadRootId ? String(m.threadRootId) : undefined,
    alsoSendToChannel: typeof m.alsoSendToChannel === "boolean" ? m.alsoSendToChannel : undefined,
    threadTitle: !recalledAt && m.threadTitle ? String(m.threadTitle) : undefined,
    threadReplyCount: recalledAt ? 0 : Number(m.threadReplyCount || m.replyCount || 0),
    threadLastRepliedAt: m.threadLastRepliedAt ? String(m.threadLastRepliedAt) : undefined,
    threadPreviewReplies: !recalledAt && Array.isArray(m.threadPreviewReplies)
      ? m.threadPreviewReplies
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => {
            const aid = String(item.authorId || "");
            return {
              id: String(item.id || ""),
              authorId: aid,
              authorName:
                members[aid]?.displayName ||
                sanitizePublicMemberLabel(String(item.authorName || ""), "成员"),
              plainText: String(item.plainText || ""),
              createdAt: String(item.createdAt || createdAt),
            };
          })
      : undefined,
    editedAt: m.editedAt ? String(m.editedAt) : undefined,
    recalledAt,
    hiddenByCurrentUser: m.hiddenByCurrentUser === true,
    creationSeq: typeof m.creationSeq === "number" && Number.isSafeInteger(m.creationSeq) && m.creationSeq > 0
      ? m.creationSeq : undefined,
    createdAt,
    status: resolvedStatus,
    reactions: recalledAt ? {} : mapRawReactions(m.reactions),
    attachments: recalledAt ? undefined : mapRawAttachments(m.attachments, id),
    card: recalledAt ? undefined : (m.card as DualLaneCardKitDocument | undefined),
    cardReferences: recalledAt ? undefined : readWorkspaceCardReferences(m.content),
  };
}

function upsertRawMemberRecord(
  target: Record<string, V1User>,
  m: Record<string, unknown> | null | undefined
): string {
  if (!m || typeof m !== "object") return "";
  const id = String(m.id || m.userId || "");
  if (!id) return "";
  const prev = target[id];
  const rawKind = String(m.kind || "");
  const rawRole = String(m.role || prev?.role || "member");
  const role: V1User["role"] =
    rawKind === "bot" || rawRole === "bot"
      ? "bot"
      : rawRole === "owner" || rawRole === "admin"
      ? rawRole
      : "member";
  const rawHandle = m.githubLogin ? String(m.githubLogin) : m.handle ? String(m.handle) : "";
  const cleanHandle =
    rawHandle && !rawHandle.startsWith("__duallane_") && role !== "bot"
      ? rawHandle
      : undefined;
  const hasExplicitRemark = "remark" in m;
  const nextRemark = hasExplicitRemark
    ? typeof m.remark === "string" && m.remark.trim()
      ? m.remark.trim()
      : undefined
    : prev?.remark;
  const rawNickname =
    typeof m.nickname === "string" && m.nickname.trim()
      ? m.nickname.trim()
      : typeof m.displayName === "string" && m.displayName.trim()
      ? m.displayName.trim()
      : typeof m.name === "string" && m.name.trim()
      ? m.name.trim()
      : prev?.nickname;
  const nextNickname = rawNickname
    ? sanitizePublicMemberLabel(rawNickname, role === "bot" ? "Bot" : id)
    : undefined;
  const candidateName =
    nextRemark || nextNickname || m.displayName || m.name || cleanHandle;
  const resolvedName = candidateName
    ? sanitizePublicMemberLabel(String(candidateName), role === "bot" ? "Bot" : id)
    : prev?.displayName && !prev.displayName.startsWith("usr_")
    ? prev.displayName
    : id;
  const hasExplicitAvatar = "avatarUrl" in m;
  const nextAvatarUrl = hasExplicitAvatar
    ? typeof m.avatarUrl === "string" && m.avatarUrl.trim()
      ? m.avatarUrl.trim()
      : undefined
    : prev?.avatarUrl;
  const hasExplicitColor = "avatarColor" in m;
  const nextAvatarColor = hasExplicitColor
    ? typeof m.avatarColor === "string" && m.avatarColor.trim()
      ? m.avatarColor.trim().toLowerCase()
      : undefined
    : prev?.avatarColor;
  const nextDescription =
    typeof m.description === "string"
      ? m.description.trim() || undefined
      : prev?.description;
  const nextBotOnline =
    typeof m.botOnline === "boolean" ? m.botOnline : prev?.botOnline;
  const hasExplicitBotId = Object.prototype.hasOwnProperty.call(m, "botId");
  const nextBotId =
    role === "bot"
      ? hasExplicitBotId
        ? typeof m.botId === "string" && m.botId.trim()
          ? m.botId.trim()
          : undefined
        : prev?.botId
      : undefined;
  const nextBio =
    typeof m.bio === "string"
      ? m.bio.trim() || undefined
      : prev?.bio;
  const nextStatusText =
    typeof m.statusText === "string"
      ? m.statusText.trim() || undefined
      : prev?.statusText;
  const nextOnline =
    role === "bot"
      ? undefined
      : typeof m.online === "boolean"
      ? m.online
      : prev?.online;
  const nextSearchDiscoverable =
    typeof m.searchDiscoverable === "boolean"
      ? m.searchDiscoverable
      : prev?.searchDiscoverable;
  target[id] = {
    id,
    displayName: resolvedName,
    nickname: nextNickname,
    remark: nextRemark,
    handle: cleanHandle || prev?.handle,
    role,
    avatarUrl: nextAvatarUrl,
    avatarColor: nextAvatarColor,
    description: nextDescription,
    ...(nextBio ? { bio: nextBio } : {}),
    ...(nextStatusText ? { statusText: nextStatusText } : {}),
    ...(typeof nextOnline === "boolean" ? { online: nextOnline } : {}),
    ...(typeof nextBotOnline === "boolean" ? { botOnline: nextBotOnline } : {}),
    ...(nextBotId ? { botId: nextBotId } : {}),
    ...(typeof nextSearchDiscoverable === "boolean"
      ? { searchDiscoverable: nextSearchDiscoverable }
      : {}),
  };
  return id;
}

function isSummaryMessage(conversation: V1Conversation, messages: V1Message[], id: string): boolean {
  if (conversation.lastMessageId) return conversation.lastMessageId === id;
  for (let index = messages.length - 1; index >= 0; index--) {
    const tail = messages[index];
    if (!tail.hiddenByCurrentUser) return tail.id === id && (!conversation.lastMessageAt || conversation.lastMessageAt === tail.createdAt);
  }
  return false;
}

function summaryFromLatestEdit(conversation: V1Conversation, messages: V1Message[]): V1Conversation {
  const tail = messages.at(-1);
  if ((!tail?.editedAt && !tail?.editedLocally) || tail.recalledAt || tail.hiddenByCurrentUser ||
      !isSummaryMessage(conversation, messages, tail.id)) return conversation;
  const lastMessageText = formatConversationPreviewText(tail.plainText);
  return lastMessageText === conversation.lastMessageText ? conversation : { ...conversation, lastMessageText };
}

function backfillMemberFromMessage(
  target: Record<string, V1User>,
  msg: V1Message
): void {
  if (!msg.senderId || msg.kind === "system") return;
  const existing = target[msg.senderId];
  if (existing && existing.displayName && !existing.displayName.startsWith("usr_")) {
    if (!existing.avatarUrl && msg.senderAvatarUrl) {
      target[msg.senderId] = { ...existing, avatarUrl: msg.senderAvatarUrl };
    }
    return;
  }
  if (msg.senderName && msg.senderName !== "成员" && !msg.senderName.startsWith("usr_")) {
    target[msg.senderId] = {
      id: msg.senderId,
      displayName: msg.senderName,
      handle: existing?.handle,
      role: msg.kind === "bot" ? "bot" : existing?.role || "member",
      avatarUrl: existing?.avatarUrl || msg.senderAvatarUrl,
    };
  }
}

function splitConversationAvatar(
  kind: V1Conversation["kind"],
  rawConv: Record<string, unknown>,
  members: Record<string, V1User>,
  memberIds: string[],
  currentUserId?: string
): { avatarUrl?: string; avatarEmoji?: string } {
  const rawVal = rawConv.avatarUrl ?? rawConv.avatarEmoji ?? rawConv.avatar;
  if (typeof rawVal === "string" && rawVal.trim()) {
    const val = rawVal.trim();
    if (
      val.startsWith("/") ||
      val.startsWith("blob:") ||
      val.startsWith("data:") ||
      val.startsWith("http://") ||
      val.startsWith("https://")
    ) {
      return { avatarUrl: val, avatarEmoji: undefined };
    }
    return { avatarUrl: undefined, avatarEmoji: val };
  }
  if (kind === "direct") {
    const otherObj =
      rawConv.otherMember && typeof rawConv.otherMember === "object"
        ? (rawConv.otherMember as Record<string, unknown>)
        : undefined;
    if (otherObj?.avatarUrl && typeof otherObj.avatarUrl === "string") {
      return { avatarUrl: otherObj.avatarUrl };
    }
    const peerId = memberIds.find((uid) => uid && uid !== currentUserId);
    if (peerId && members[peerId]?.avatarUrl) {
      return { avatarUrl: members[peerId].avatarUrl };
    }
  }
  return {};
}

// Snapshot, conversation and message events all carry the same viewer-specific
// conversation. The message author (especially a system notice) is not its peer.
function conversationMetadata(
  raw: Record<string, unknown>,
  members: Record<string, V1User>,
  currentUserId?: string,
  previous?: V1Conversation,
  pendingNotification = false,
) {
  const type = raw.kind || raw.type || previous?.kind;
  const kind: V1Conversation["kind"] = type === "saved" || type === "direct" ? type : "group";
  const listed = Array.isArray(raw.members)
    ? raw.members.map((member) => upsertRawMemberRecord(members, member)).filter(Boolean)
    : Array.isArray(raw.memberIds) ? raw.memberIds.map(String).filter(Boolean) : undefined;
  const otherId = kind === "direct" && raw.otherMember && typeof raw.otherMember === "object"
    ? upsertRawMemberRecord(members, raw.otherMember as Record<string, unknown>) : undefined;
  const memberIds = !listed?.length && otherId && otherId !== currentUserId
    ? [currentUserId, otherId].filter((id): id is string => Boolean(id))
    : listed ? [...new Set(listed)] : previous?.memberIds ?? [];
  const peerId = kind === "direct" ? memberIds.find((id) => id !== currentUserId) : undefined;
  const peer = peerId ? members[peerId] : undefined;
  const title = kind === "saved" ? "我的收藏" : String(
    raw.displayTitle || peer?.remark || raw.title || raw.name || peer?.displayName || previous?.title || "未命名对话"
  );
  const hasAvatar = "avatarEmoji" in raw || "avatarUrl" in raw || "avatar" in raw;
  const avatar = kind === "direct" || hasAvatar
    ? splitConversationAvatar(kind, raw, members, memberIds, currentUserId) : {};
  const keepAvatar = !hasAvatar && !avatar.avatarUrl && kind === previous?.kind;
  const capabilities = raw.capabilities && typeof raw.capabilities === "object"
    ? raw.capabilities as Record<string, unknown> : undefined;
  return {
    kind, title, memberIds,
    avatarUrl: keepAvatar ? previous.avatarUrl : avatar.avatarUrl,
    avatarEmoji: keepAvatar ? previous.avatarEmoji : avatar.avatarEmoji,
    peerLastReadAt: typeof raw.peerLastReadAt === "string" && raw.peerLastReadAt.trim()
      ? raw.peerLastReadAt.trim() : previous?.peerLastReadAt,
    notificationLevel: pendingNotification ? previous?.notificationLevel
      : parseNotificationLevel(raw.notificationLevel) ?? previous?.notificationLevel,
    myGroupRole: typeof raw.myGroupRole === "string" && raw.myGroupRole ? raw.myGroupRole : previous?.myGroupRole,
    capabilities: capabilities ? {
      canEditGroup: Boolean(capabilities.canEditGroup),
      canInviteMembers: Boolean(capabilities.canInviteMembers),
      canRemoveMembers: Boolean(capabilities.canRemoveMembers),
      canPin: Boolean(capabilities.canPin),
    } : previous?.capabilities,
  };
}

export function parseRawSystemAnnouncement(rawAnn: unknown): SystemAnnouncementDTO | null {
  if (!rawAnn || typeof rawAnn !== "object" || Array.isArray(rawAnn)) return null;
  const a = rawAnn as Record<string, unknown>;
  const id = String(a.id || "").trim();
  const title = String(a.title || "").trim();
  const content = String(a.content || "").trim();
  if (!id || (!title && !content)) return null;
  const displayMode: "once" | "always" = a.displayMode === "always" ? "always" : "once";
  return {
    id,
    enabled: Boolean(a.enabled),
    displayMode,
    badge: typeof a.badge === "string" && a.badge.trim() ? a.badge.trim() : undefined,
    title,
    content,
    ctaLabel: typeof a.ctaLabel === "string" && a.ctaLabel.trim() ? a.ctaLabel.trim() : undefined,
    ctaUrl: typeof a.ctaUrl === "string" && a.ctaUrl.trim() ? a.ctaUrl.trim() : undefined,
    updatedAt: typeof a.updatedAt === "string" ? a.updatedAt : undefined,
    updatedBy: typeof a.updatedBy === "string" ? a.updatedBy : undefined,
    shouldShow: typeof a.shouldShow === "boolean" ? a.shouldShow : Boolean(a.enabled),
  };
}

export function parseBootstrapPayload(raw: Record<string, unknown>) {
  const authObj = (raw.auth || {}) as Record<string, unknown>;
  const workspaceEnabled = authObj.enabled !== false;
  const boundEmail =
    typeof authObj.boundEmail === "string" ? authObj.boundEmail.trim() : "";
  const systemAnnouncement = parseRawSystemAnnouncement(raw.announcement);
  const userObj = (authObj.currentUser || raw.currentUser || raw.user || {}) as Record<
    string,
    unknown
  >;
  const currentUser: V1User | null = userObj.id
    ? {
        id: String(userObj.id),
        displayName: String(userObj.nickname || userObj.displayName || userObj.name || "我"),
        nickname:
          typeof userObj.nickname === "string" && userObj.nickname.trim()
            ? userObj.nickname.trim()
            : typeof userObj.displayName === "string" && userObj.displayName.trim()
            ? userObj.displayName.trim()
            : undefined,
        handle: userObj.githubLogin
          ? String(userObj.githubLogin)
          : userObj.handle
          ? String(userObj.handle)
          : undefined,
        role: (userObj.role as V1User["role"]) || "member",
        avatarUrl: userObj.avatarUrl ? String(userObj.avatarUrl) : undefined,
        ...(typeof userObj.searchDiscoverable === "boolean"
          ? { searchDiscoverable: userObj.searchDiscoverable }
          : {}),
      }
    : null;

  const policyObj = (raw.policy || {}) as Record<string, unknown>;
  const quotaUsedBytes = Number(policyObj.usedTodayBytes || 0);
  const quotaLimitBytes = Number(policyObj.dailyQuotaBytes || 512 * 1024 * 1024);

  const members: Record<string, V1User> = {};
  const rawMembers = Array.isArray(raw.members) ? raw.members : [];
  for (const m of rawMembers as Array<Record<string, unknown>>) {
    upsertRawMemberRecord(members, m);
  }
  if (currentUser && !members[currentUser.id]) {
    members[currentUser.id] = currentUser;
  }

  const conversations: Record<string, V1Conversation> = {};
  const conversationOrder: string[] = [];
  const messagesByConv: Record<string, V1Message[]> = {};
  const rawConvs = Array.isArray(raw.conversations) ? raw.conversations : [];
  for (const c of rawConvs as Array<Record<string, unknown>>) {
    const id = String(c.id || "");
    if (!id) continue;
    conversationOrder.push(id);
    const metadata = conversationMetadata(c, members, currentUser?.id);
    const lastMsg = (c.lastMessage || {}) as Record<string, unknown>;
    const rawLastText = c.lastMessagePlainText
      ? String(c.lastMessagePlainText)
      : c.lastMessageText
      ? String(c.lastMessageText)
      : lastMsg.plainText
      ? String(lastMsg.plainText)
      : undefined;
    const rawLastSenderId = c.lastMessageSenderId
      ? String(c.lastMessageSenderId)
      : lastMsg.authorId
      ? String(lastMsg.authorId)
      : lastMsg.senderId
      ? String(lastMsg.senderId)
      : undefined;
    const rawLastSenderName = c.lastMessageSenderName
      ? String(c.lastMessageSenderName)
      : lastMsg.authorRemark
      ? String(lastMsg.authorRemark)
      : lastMsg.authorNickname
      ? String(lastMsg.authorNickname)
      : lastMsg.authorName
      ? String(lastMsg.authorName)
      : lastMsg.authorDisplayName
      ? String(lastMsg.authorDisplayName)
      : lastMsg.senderName
      ? String(lastMsg.senderName)
      : undefined;
    const resolvedLastSenderName =
      rawLastSenderId && members[rawLastSenderId]?.displayName
        ? members[rawLastSenderId].displayName
        : rawLastSenderName
        ? sanitizePublicMemberLabel(rawLastSenderName, "成员")
        : undefined;
    conversations[id] = {
      id,
      ...metadata,
      ...readConversationUnread(c),
      pinnedMessageIds: Array.isArray(c.pinnedMessageIds) ? c.pinnedMessageIds.map(String) : [],
      lastMessageId: String(c.lastMessageId || lastMsg.id || "") || undefined,
      lastMessageText: rawLastText !== undefined ? formatConversationPreviewText(rawLastText) : undefined,
      lastMessageAt: c.lastMessageAt
        ? String(c.lastMessageAt)
        : lastMsg.createdAt
        ? String(lastMsg.createdAt)
        : undefined,
      lastMessageSenderId: rawLastSenderId,
      lastMessageSenderName: resolvedLastSenderName,
    };
    const rawMsgs = Array.isArray(c.latestMessages)
      ? c.latestMessages
      : Array.isArray(c.messages)
      ? c.messages
      : [];
    messagesByConv[id] = rawMsgs.filter((msg) => msg && (!msg.conversationId || msg.conversationId === id)).map((msg) => {
      const mapped = mapRawMessage(id, msg as Record<string, unknown>, members, {
        currentUserId: currentUser?.id,
        convKind: metadata.kind,
        peerLastReadAt: metadata.peerLastReadAt,
      });
      backfillMemberFromMessage(members, mapped);
      return mapped;
    });
  }

  const eventCursor = Number(raw.eventCursor || 0);
  const hasEmbeddedPreferences = Boolean(
    raw.preferences && typeof raw.preferences === "object" && !Array.isArray(raw.preferences)
  );
  const userPreferences: Record<string, unknown> = hasEmbeddedPreferences
    ? { ...(raw.preferences as Record<string, unknown>) }
    : {};
  const pinnedConversationIds: string[] = Array.isArray(userPreferences.pinnedConversationIds)
    ? userPreferences.pinnedConversationIds.map(String).filter(Boolean)
    : [];

  return {
    workspaceEnabled,
    currentUser,
    boundEmail,
    systemAnnouncement,
    quotaUsedBytes,
    quotaLimitBytes,
    members,
    conversations,
    conversationOrder,
    messagesByConv,
    eventCursor,
    hasEmbeddedPreferences,
    userPreferences,
    pinnedConversationIds,
  };
}

const LAST_CONVERSATION_KEY = "duallane:v1:last-conversation:v2";
const LEGACY_SHELL_KEY = "duallane:v1:shell-snapshot:v1";

// Only resume navigation after the server confirms both identity and membership.
// A browser snapshot cannot authorize access to cached messages or attachments.
function lastConversationFor(userId: string): string | null {
  try {
    const storage = window.localStorage;
    const raw = storage.getItem(LAST_CONVERSATION_KEY) || storage.getItem(LEGACY_SHELL_KEY);
    storage.removeItem(LEGACY_SHELL_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as {
      userId?: string;
      currentUser?: { id?: string };
      activeConversationId?: string;
    };
    if ((saved.userId ?? saved.currentUser?.id) !== userId) return null;
    return typeof saved.activeConversationId === "string" ? saved.activeConversationId : null;
  } catch {
    return null;
  }
}

function rememberConversation(state?: WorkspaceState) {
  if (state?.isPreviewMode || typeof window === "undefined") return;
  try {
    const storage = window.localStorage;
    storage.removeItem(LEGACY_SHELL_KEY);
    if (state?.currentUser && state.activeConversationId) {
      storage.setItem(LAST_CONVERSATION_KEY, JSON.stringify({
        userId: state.currentUser.id,
        activeConversationId: state.activeConversationId,
      }));
    } else {
      storage.removeItem(LAST_CONVERSATION_KEY);
    }
  } catch {
    // Navigation also works in private browsing.
  }
}

function visibleEntries<T>(entries: Record<string, T>, conversations: Record<string, V1Conversation>) {
  return Object.fromEntries(Object.entries(entries).filter(([id]) => Object.hasOwn(conversations, id)));
}

function newWorkspaceSession(sessionEpoch: number) {
  return {
    sessionEpoch,
    isPreviewMode: false,
    hasMoreBeforeByConv: {},
    loadingOlderByConv: {},
    authStatus: "checking",
    workspaceAvailability: "checking",
    workspaceStatusMessage: null,
    logoutWarning: null,
    connectionStatus: "connected",
    currentUser: null,
    boundEmail: "",
    systemAnnouncement: null,
    dismissedAnnouncementKey: null,
    quotaUsedBytes: 0,
    quotaLimitBytes: 512 * 1024 * 1024,
    conversations: {},
    conversationOrder: [],
    pinnedConversationIds: [],
    userPreferences: {},
    messagesByConv: {},
    cardRevisions: {},
    members: {},
    activeConversationId: null,
    conversationEntry: null,
    liveIncomingIdsByConv: {},
    highlightedMessageId: null,
    historyTarget: null,
    historyGapsByConv: {},
    threadsByRootId: {},
    recalledMessageIds: new Map<string, string>(),
    drafts: {},
    scrollTops: {},
    typingByConv: {},
    recalledDrafts: {},
  } satisfies Partial<WorkspaceState>;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  function applyMessageRecall(
    messageId: string, conversationId: string, at: string, raw: Record<string, unknown>,
    projection: Record<string, unknown> = {},
  ) {
    const state = get();
    const rows = state.messagesByConv[conversationId] || [];
    const target = rows.find((row) => row.id === messageId);
    const rootId = typeof raw.threadRootId === "string" ? raw.threadRootId : target?.threadRootId;
    const next = projectRecall(state, conversationId, messageId, at, rootId);
    const conversation = state.conversations[conversationId];
    const summary = conversation && recallMatchesSummary(conversation, rows, projection, messageId);
    const senderId = target?.senderId || String(raw.authorId || raw.senderId ||
      (summary && conversation.lastMessageSenderId) || "");
    const senderName = target?.senderName || state.members[senderId]?.displayName ||
      (summary && conversation.lastMessageSenderName);
    const preview = senderId && senderId === state.currentUser?.id
      ? "你撤回了一条消息" : senderName ? senderName + " 撤回了一条消息" : "消息已撤回";
    const first = next.recalledMessageIds !== state.recalledMessageIds;
    if (first) {
      discardUnavailableMedia((file) => sourceRecalled(next.recalledMessageIds, file.sourceMessageId, file.threadRootId));
    }
    if (!conversation) {
      if (first) set(next);
      return;
    }
    const live = state.liveIncomingIdsByConv[conversationId] || [];
    const wasUnread = first && (live.includes(messageId) || conversation.firstUnreadMessageId === messageId ||
      (target && unreadMessage(target, state.currentUser?.id) && target.creationSeq !== undefined &&
        conversation.lastReadSeq !== undefined && target.creationSeq > conversation.lastReadSeq));
    const unread = readConversationUnread(projection, conversation, {
      unreadDelta: wasUnread ? -1 : 0,
      mentionDelta: wasUnread && target && messageMentionsCurrentUser(target, state.currentUser?.id, conversation.kind === "group") ? -1 : 0,
    });
    const remaining = remainingLiveIds(live, rows, conversation, unread).filter((id) => id !== messageId);
    if (!unread.unreadCount || unread.firstUnreadMessageId === messageId) unread.firstUnreadMessageId = remaining[0] ?? null;
    set({
      ...next,
      liveIncomingIdsByConv: live.length === remaining.length ? state.liveIncomingIdsByConv
        : { ...state.liveIncomingIdsByConv, [conversationId]: remaining },
      conversations: { ...state.conversations, [conversationId]: {
        ...conversation, ...unread,
        ...(summary ? {
          lastMessageId: messageId, lastMessageText: preview,
          lastMessageSenderId: undefined, lastMessageSenderName: undefined,
        } : {}),
      } },
    });
  }

  function mapHistory(state: WorkspaceState, conversationId: string, rows: Array<Record<string, unknown>>) {
    const conv = state.conversations[conversationId];
    const members = { ...state.members };
    const messages = rows.map((raw) => {
      const message = mapRawMessage(conversationId, raw, members, {
        currentUserId: state.currentUser?.id,
        convKind: conv?.kind,
        peerLastReadAt: conv?.peerLastReadAt,
      });
      backfillMemberFromMessage(members, message);
      return redactRecalled(message, state.recalledMessageIds);
    });
    return { messages, members };
  }

  async function readHistoryWindow(
    conversationId: string,
    cursor: { target: HistoryTarget } | { after: string },
  ) {
    const initial = get();
    const target = "target" in cursor ? cursor.target : null;
    const after = "after" in cursor ? cursor.after : undefined;
    if (!initial.conversations[conversationId] || initial.isPreviewMode) return false;
    try {
      const res = await apiV1.listMessages(conversationId, target
        ? { around: target.messageId, limit: 80 }
        : { after, limit: 60 });
      const snap = get();
      const gaps = snap.historyGapsByConv[conversationId] || [];
      if (snap.sessionEpoch !== initial.sessionEpoch || snap.activeConversationId !== conversationId ||
        !snap.conversations[conversationId] || !Array.isArray(res.messages) || !res.messages.length ||
        (target && snap.historyTarget !== target) || (after && !gaps.includes(after))) return false;
      const current = snap.messagesByConv[conversationId] || [];
      const page = mapHistory(snap, conversationId, res.messages);
      const merged = addHistoryPage(current, gaps, page.messages, after);
      if (target && !merged.messages.some((m) => m.id === target.messageId && !m.hiddenByCurrentUser)) return false;
      if (after && merged.gaps.includes(after)) return false;
      set({
        members: page.members,
        messagesByConv: { ...snap.messagesByConv, [conversationId]: merged.messages },
        historyGapsByConv: { ...snap.historyGapsByConv, [conversationId]: merged.gaps },
        ...(target && {
          historyTarget: { ...target, state: "located" as const },
          hasMoreBeforeByConv: { ...snap.hasMoreBeforeByConv, [conversationId]: true },
        }),
      });
      return true;
    } catch {
      return false;
    }
  }

  const historyRequests = new Map<string, object>();
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const readRequests = new Map<
    string,
    { token: object; queuedMessageId?: string; retryTimer?: ReturnType<typeof setTimeout> }
  >();
  const notificationWrites = new Map<string, {
    confirmed?: ConversationNotificationLevel;
    submitted: ConversationNotificationLevel;
    desired: ConversationNotificationLevel;
    done: Promise<void>;
  }>();

  function showNotificationLevel(id: string, level: ConversationNotificationLevel | undefined) {
    set((s) => {
      const conversation = s.conversations[id];
      if (!conversation || conversation.notificationLevel === level) return s;
      return { conversations: { ...s.conversations, [id]: { ...conversation, notificationLevel: level } } };
    });
  }

  let bootstrapRevision = 0;
  let signOutTarget: string | undefined;
  let groupAvatarSession = new AbortController();

  const revokedConversations = new Set<string>();
  const pinWrites = createPinWrites<V1Conversation>(get, set, apiV1, (text) => useEmoteStore.getState().showToast(text));

  function pruneRemovedConversations(conversations: Record<string, V1Conversation>) {
    const state = get();
    const removed = new Set(Object.keys(state.conversations).filter((id) => !Object.hasOwn(conversations, id)));
    if (!removed.size) return;
    const removedMessages = new Set<string>();
    for (const id of removed) {
      revokedConversations.add(id);
      pinWrites.forget(id);
      clearTimeout(readRequests.get(id)?.retryTimer);
      readRequests.delete(id);
      notificationWrites.delete(id);
      historyRequests.delete(id);
      clearTimeout(typingTimers.get(id));
      typingTimers.delete(id);
      for (const message of state.messagesByConv[id] || []) removedMessages.add(message.id);
      if (state.currentUser && !state.isPreviewMode) void forgetWorkspaceConversation(state.currentUser.id, id);
    }
    const activeRemoved = !!state.activeConversationId && removed.has(state.activeConversationId);
    const ui = useLaneStore.getState();
    if (activeRemoved || (ui.inspectorFile?.conversationId && removed.has(ui.inspectorFile.conversationId))) {
      ui.closeInspector();
      useLaneStore.setState({ inspectorFile: null, pendingMention: null });
    }
    if (ui.lightboxItems.some((item) => item.conversationId && removed.has(item.conversationId))) {
      useLaneStore.setState({ lightboxOpen: false, lightboxItems: [], lightboxIndex: 0 });
    }
    if (ui.searchConversationId && removed.has(ui.searchConversationId)) ui.setSearchOpen(false);
    if (activeRemoved && ui.activeLane === "workspace") ui.setMobileView("list");
    set({
      conversations,
      conversationOrder: state.conversationOrder.filter((id) => !removed.has(id)),
      ...visiblePreferences(state, conversations),
      drafts: visibleEntries(state.drafts, conversations),
      scrollTops: visibleEntries(state.scrollTops, conversations),
      messagesByConv: visibleEntries(state.messagesByConv, conversations),
      historyGapsByConv: visibleEntries(state.historyGapsByConv, conversations),
      hasMoreBeforeByConv: visibleEntries(state.hasMoreBeforeByConv, conversations),
      loadingOlderByConv: visibleEntries(state.loadingOlderByConv, conversations),
      liveIncomingIdsByConv: visibleEntries(state.liveIncomingIdsByConv, conversations),
      typingByConv: visibleEntries(state.typingByConv, conversations),
      threadsByRootId: Object.fromEntries(Object.entries(state.threadsByRootId).filter(([id, thread]) =>
        !removedMessages.has(id) && !thread.replies.some((reply) => removed.has(reply.conversationId)))),
      recalledDrafts: Object.fromEntries(Object.entries(state.recalledDrafts).filter(([id]) => !removedMessages.has(id))),
      ...(activeRemoved ? { activeConversationId: null, conversationEntry: null } : {}),
      ...(state.historyTarget && removed.has(state.historyTarget.conversationId)
        ? { historyTarget: null, highlightedMessageId: null } : {}),
    });
    if (activeRemoved) rememberConversation(get());
  }

  function removeConversation(id: string) {
    ++bootstrapRevision;
    if (!get().conversations[id]) {
      // Removal can beat the join snapshot. A late creation or system row
      // must still wait for an authoritative rejoin before becoming visible.
      revokedConversations.add(id);
      return;
    }
    const conversations = { ...get().conversations };
    delete conversations[id];
    pruneRemovedConversations(conversations);
  }

  function resetWorkspaceSession() {
    revokedConversations.clear();
    pinWrites.reset();
    signOutTarget = undefined;
    groupAvatarSession.abort();
    groupAvatarSession = new AbortController();
    teardownWorkspaceSocket();
    historyRequests.clear();
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
    for (const entry of readRequests.values()) clearTimeout(entry.retryTimer);
    readRequests.clear();
    notificationWrites.clear();
    useEmoteStore.getState().resetSession();
    const ui = useLaneStore.getState();
    useLaneStore.setState({
      inspectorOpen: false,
      inspectorThreadRootId: null,
      inspectorReplyId: null,
      inspectorFile: null,
      contactsOpen: false,
      pendingMention: null,
      profileModalUserId: null,
      settingsOpen: false,
      adminConsoleOpen: false,
      ...(ui.activeLane === "workspace" ? {
        searchOpen: false,
        searchConversationId: null,
        lightboxOpen: false,
        lightboxItems: [],
        lightboxIndex: 0,
      } : {}),
    });
    return newWorkspaceSession(get().sessionEpoch + 1);
  }

  function endWorkspaceSession(availability: WorkspaceAvailability, message: string | null = null) {
    rememberConversation();
    set({
      ...resetWorkspaceSession(),
      authStatus: "unauthenticated",
      workspaceAvailability: availability,
      workspaceStatusMessage: message,
    });
  }

  async function confirmLogout(userId: string, retry: boolean) {
    const revision = bootstrapRevision;
    const { sessionEpoch } = get();
    const isCurrent = () => revision === bootstrapRevision && sessionEpoch === get().sessionEpoch &&
      !get().currentUser && signOutTarget === userId;
    try {
      if (retry) {
        set({ logoutWarning: "retrying" });
        // Another tab can replace the shared cookie while our request is offline.
        // Verify ownership without hydrating that account or showing its contents.
        const { currentUser } = parseBootstrapPayload(await apiV1.getBootstrap());
        if (!isCurrent()) return;
        if (currentUser?.id !== userId) {
          signOutTarget = undefined;
          set({ logoutWarning: currentUser ? "accountChanged" : null });
          return;
        }
      }
      await apiV1.logout(userId);
    } catch (err) {
      if (!isCurrent()) return;
      if (!(err instanceof ApiClientError && err.status === 401)) {
        set({ logoutWarning: "unconfirmed" });
        return;
      }
    }
    if (isCurrent()) {
      signOutTarget = undefined;
      set({ logoutWarning: null });
    }
  }

  const applyReadProjection = (
    conversationId: string, raw: Record<string, unknown>, atRequest?: WorkspaceState,
  ) => {
    set((state) => {
      const conversation = state.conversations[conversationId];
      if (!conversation || !unreadProjection(raw, conversation)) return state;

      const messages = state.messagesByConv[conversationId] || [];
      const marker = typeof raw.lastReadMessageId === "string" ? raw.lastReadMessageId : null;
      const before = atRequest?.conversations[conversationId];
      // A newer viewer projection may already have confirmed this write
      // and counted messages outside the loaded window.
      if (before && (typeof raw.lastReadSeq === "number"
        ? before.lastReadSeq !== raw.lastReadSeq && conversation.lastReadSeq === raw.lastReadSeq
        : marker && before.lastReadMessageId !== marker && conversation.lastReadMessageId === marker)) return state;
      const markerIndex = marker ? messages.findIndex((message) => message.id === marker) : -1;
      const live = state.liveIncomingIdsByConv[conversationId] || [];
      const readTime = typeof raw.readAt === "string" ? Date.parse(raw.readAt) : NaN;
      const knownUnread = new Map(messages.filter((message, index) => {
        if (!unreadMessage(message, state.currentUser?.id)) return false;
        if (typeof raw.lastReadSeq === "number" && message.creationSeq !== undefined) {
          return message.creationSeq > raw.lastReadSeq;
        }
        return markerIndex >= 0 ? index > markerIndex : Date.parse(message.createdAt) > readTime;
      }).map((message) => [message.id, message]));
      const remaining = live.filter((id) => knownUnread.has(id));
      // Only arrivals during an HTTP write can be missing from its snapshot.
      // A viewer's realtime count already reflects edits and recalls on other devices.
      const previous = atRequest && new Set(atRequest.liveIncomingIdsByConv[conversationId]);
      const concurrent = previous ? remaining.filter((id) => !previous.has(id)) : [];
      const count = typeof raw.unreadCount === "number" ? Math.max(concurrent.length, raw.unreadCount) : remaining.length;
      const knownMentions = (ids: string[]) => ids.filter((id) => {
        const row = knownUnread.get(id);
        return row && messageMentionsCurrentUser(row, state.currentUser?.id, conversation.kind === "group");
      }).length;
      const mentions = typeof raw.mentionCount === "number" ? Math.max(knownMentions(concurrent), raw.mentionCount)
        : count === remaining.length ? knownMentions(remaining) : Math.max(knownMentions(remaining), conversation.mentionCount);
      const nextUnread = readConversationUnread(
        {
          ...raw,
          unreadCount: count,
          mentionCount: mentions,
          firstUnreadMessageId: raw.firstUnreadMessageId ?? remaining[0] ?? null,
        },
        conversation
      );
      return {
        conversations: {
          ...state.conversations,
          [conversationId]: {
            ...conversation,
            ...nextUnread,
          },
        },
        liveIncomingIdsByConv: { ...state.liveIncomingIdsByConv, [conversationId]: nextUnread.unreadCount ? remaining : [] },
      };
    });
  };

  let inviteRevision = 0;
  let privateRoomAccount: string | undefined;

  function cancelP2PInvite() {
    ++inviteRevision;
    if (get().pendingP2PInvite) set({ pendingP2PInvite: null });
  }

  function resetPrivateRoom() {
    const { p2pSessionEpoch, p2pMessages } = get();
    const epoch = p2pSessionEpoch + 1;
    ++inviteRevision;
    privateRoomAccount = undefined;
    queuedP2PFileBytes.clear();
    const ui = useLaneStore.getState();
    if (ui.directMatch || (ui.activeLane === "p2p" && ui.searchOpen)) {
      useLaneStore.setState({ directMatch: null, ...(ui.activeLane === "p2p" && { searchOpen: false }) });
    }
    set({ p2pSessionEpoch: epoch, p2pRoom: null, p2pAesKey: null, p2pMessages: [], p2pDraft: "", pendingP2PInvite: null });
    teardownP2PTransport();
    const urls = new Set(p2pMessages.flatMap((m) => m.attachment ? [m.attachment.blobUrl] : []));
    if (useLaneStore.getState().lightboxItems.some((item) => urls.has(item.url))) {
      useLaneStore.setState({ lightboxOpen: false, lightboxItems: [], lightboxIndex: 0 });
    }
    for (const url of urls) URL.revokeObjectURL(url);
    return epoch;
  }

  const wireP2PSession = (roomId: string, key: CryptoKey) => {
    teardownP2PTransport();
    if (typeof window === "undefined" || typeof WebSocket === "undefined") return;

    // Key object identity changes even if the user leaves and reopens the same invite.
    const isCurrent = () => get().p2pAesKey === key;
    let flushing = false;
    const flushQueuedMessages = async (transport: P2PRoomTransport) => {
      const queued = get().p2pMessages.filter((m) => m.isOwn && m.deliveryStatus === "queued");
      for (const item of queued) {
        if (!isCurrent() || !get().p2pRoom?.remotePeerCount || !transport.isOpen()) return;
        if (!get().p2pMessages.some((m) => m.id === item.id && m.deliveryStatus === "queued")) continue;
        set((s) => ({
          p2pMessages: s.p2pMessages.map((m) =>
            m.id === item.id ? { ...m, deliveryStatus: "sending" } : m
          ),
        }));
        const queuedFile = queuedP2PFileBytes.get(item.id);
        let ok = false;
        if (queuedFile) {
          ok = await transport.sendFile({
            id: item.id,
            author: item.senderName,
            fileName: queuedFile.fileName,
            mimeType: queuedFile.mimeType,
            bytes: queuedFile.bytes,
            caption: queuedFile.caption,
            at: item.createdAt,
          }).catch(() => false);
          if (!isCurrent()) return;
          if (ok) {
            queuedP2PFileBytes.delete(item.id);
          }
        } else {
          ok = await transport.sendChat({
            id: item.id,
            author: item.senderName,
            body: item.text,
            at: item.createdAt,
            replyToId: item.replyToId,
          }).catch(() => false);
          if (!isCurrent()) return;
        }
        set((s) => ({
          p2pMessages: s.p2pMessages.map((m) =>
            m.id === item.id
              ? {
                  ...m,
                  deliveryStatus: ok
                    ? m.deliveryStatus === "delivered"
                      ? "delivered"
                      : "sent"
                    : "queued",
                }
              : m
          ),
        }));
      }
    };

    const transport = connectP2PRoomTransport(roomId, key, {
      onPresenceChange: (update) => {
        if (!isCurrent()) return;
        set((s) =>
          s.p2pRoom && s.p2pRoom.roomId === roomId
            ? {
                p2pRoom: {
                  ...s.p2pRoom,
                  status: update.status,
                  connectedPeers: update.connectedPeers,
                  remotePeerCount: update.remotePeerCount,
                  errorMessage: update.errorMessage,
                },
              }
            : s
        );
        if (update.remotePeerCount > 0 && activeP2PTransport && !flushing) {
          flushing = true;
          void flushQueuedMessages(activeP2PTransport).finally(() => { flushing = false; });
        }
      },
      onIncomingChat: (incoming) => {
        if (!isCurrent()) return;
        set((s) => {
          if (s.p2pMessages.some((m) => m.id === incoming.id)) return s;
          const nextMsg: P2PChatMessage = {
            id: incoming.id,
            senderName: incoming.author,
            isOwn: false,
            text: incoming.body,
            replyToId: incoming.replyToId,
            createdAt: incoming.at,
            deliveryStatus: "delivered",
            reactions: {},
          };
          return {
            p2pMessages: [...s.p2pMessages, nextMsg],
            p2pRoom: s.p2pRoom
              ? { ...s.p2pRoom, keyMismatchWarning: false }
              : s.p2pRoom,
          };
        });
      },
      onIncomingFile: (incoming) => {
        if (!isCurrent() || get().p2pMessages.some((m) => m.id === incoming.id)) {
          URL.revokeObjectURL(incoming.attachment.blobUrl);
          return;
        }
        set((s) => {
          const nextMsg: P2PChatMessage = {
            id: incoming.id,
            senderName: incoming.author,
            isOwn: false,
            text: incoming.caption || "",
            createdAt: incoming.at,
            deliveryStatus: "delivered",
            reactions: {},
            attachment: incoming.attachment,
          };
          return {
            p2pMessages: [...s.p2pMessages, nextMsg],
            p2pRoom: s.p2pRoom
              ? { ...s.p2pRoom, keyMismatchWarning: false }
              : s.p2pRoom,
          };
        });
      },
      onDeliveryAck: (messageId) => {
        if (!isCurrent()) return;
        set((s) => ({
          p2pMessages: s.p2pMessages.map((m) =>
            m.id === messageId ? { ...m, deliveryStatus: "delivered" } : m
          ),
        }));
      },
      onKeyMismatch: () => {
        if (!isCurrent()) return;
        set((s) => ({
          p2pRoom: s.p2pRoom
            ? {
                ...s.p2pRoom,
                keyMismatchWarning: true,
              }
            : s.p2pRoom,
        }));
      },
    });
    activeP2PTransport = transport;
  };

  const connectWorkspaceRealtime = (userId: string, initialCursor: number) => {
    teardownWorkspaceSocket();
    if (
      typeof window === "undefined" ||
      typeof WebSocket === "undefined" ||
      get().isPreviewMode
    ) {
      return;
    }

    let cursor = Math.max(0, Math.trunc(initialCursor || 0));
    const epoch = get().sessionEpoch;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && get().sessionEpoch === epoch &&
      get().currentUser?.id === userId && !get().isPreviewMode;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let paused = false;
    let needsSnapshot = false;
    let snapshotAttempt = 0;
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    const resume = () => {
      if (!paused || !current() || document.visibilityState === "hidden") return;
      paused = false;
      attempts = 0;
      set({ connectionStatus: "reconnecting" });
      void reconnect();
    };
    const scheduleReconnect = () => {
      if (!current()) return;
      if (attempts >= 4) {
        paused = true;
        set({ connectionStatus: "offline" });
        window.addEventListener("online", resume, { signal });
        document.addEventListener("visibilitychange", resume, { signal });
        return;
      }
      set({ connectionStatus: "reconnecting" });
      timer = setTimeout(reconnect, 1800 * 2 ** attempts);
      attempts += 1;
    };
    const reconnect = async () => {
      if (!current() || activeWorkspaceSocket) return;
      if (needsSnapshot) return get().bootstrapWorkspace();
      const verified = await confirmWorkspaceReconnect();
      if (!current() || activeWorkspaceSocket || needsSnapshot) return;
      if (verified) openSocket();
      else scheduleReconnect();
    };
    const requestSnapshot = () => {
      needsSnapshot = true;
      const ws = activeWorkspaceSocket;
      activeWorkspaceSocket = null;
      ws?.close();
      set({ connectionStatus: "reconnecting" });
      return reconnect();
    };
    workspaceReconnect = {
      controller,
      refreshIfBehind: (head, missedConversation) => {
        // Once delivery is stopped the replacement snapshot may legitimately rebase the cursor.
        if (!current() || needsSnapshot || (head >= cursor && !missedConversation)) return;
        return requestSnapshot();
      },
      trackSnapshot: () => {
        if (!needsSnapshot) return;
        clearTimeout(timer);
        paused = false;
        const attempt = ++snapshotAttempt;
        return () => {
          // Success replaces the controller. A superseding refresh owns any remaining retries.
          if (attempt === snapshotAttempt && current() && !activeWorkspaceSocket) scheduleReconnect();
        };
      },
    };
    const openSocket = () => {
      if (!current()) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws/workspace`);
      activeWorkspaceSocket = ws;

      ws.addEventListener("open", () => {
        if (activeWorkspaceSocket !== ws) return;
        ws.send(JSON.stringify({ type: "hello", version: 1, lastSeq: cursor, expectedUserId: userId }));
      });

      ws.addEventListener("message", (ev) => {
        if (activeWorkspaceSocket !== ws || typeof ev.data !== "string") return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }

        if (frame.type === "error" && (frame.error as { code?: string } | null)?.code === "auth.required") {
          get().invalidateWorkspaceSession(false);
          return;
        }

        if (frame.type === "ready") {
          attempts = 0;
          // The server sends ready before its replay. Persist only delivered events.
          if (frame.replayCount === 0 && typeof frame.currentSeq === "number" && frame.currentSeq > cursor) {
            cursor = frame.currentSeq;
            void setWorkspaceSyncCursor(userId, cursor);
          }
          set({ connectionStatus: "connected" });
          return;
        }

        if (frame.type === "sync.required") {
          // The server has stopped delivery. Its advertised head is not a delivered event.
          void requestSnapshot();
          return;
        }

        if (frame.type === "event" && frame.event && typeof frame.event === "object") {
          const eventObj = frame.event as Record<string, unknown>;
          const seq = Number(eventObj.seq || 0);
          if (seq > 0 && seq <= cursor) return;
          if (seq > cursor) {
            cursor = seq;
            void setWorkspaceSyncCursor(userId, cursor);
          }
          get().applyRealtimeEvent(eventObj);
        }
      });

      ws.addEventListener("close", () => {
        if (activeWorkspaceSocket !== ws) return;
        activeWorkspaceSocket = null;
        if (get().authStatus === "authenticated") scheduleReconnect();
      });
    };

    openSocket();
  };

  // Schedule one expiry per conversation. Typing updates move the next
  // deadline, so the timeline does not need a second per-second render timer.
  function scheduleTypingExpiry(convId: string) {
    clearTimeout(typingTimers.get(convId));
    const entries = get().typingByConv[convId];
    if (!entries?.length) {
      typingTimers.delete(convId);
      return;
    }
    const next = entries.reduce((time, entry) => Math.min(time, entry.expiresAt), Infinity);
    const timer = setTimeout(() => {
      if (typingTimers.get(convId) !== timer) return;
      const now = Date.now();
      set((s) => {
        const list = s.typingByConv[convId];
        if (!list?.length) return s;
        const active = list.filter((entry) => entry.expiresAt > now);
        if (active.length === list.length) return s;
        const typingByConv = { ...s.typingByConv };
        if (active.length) typingByConv[convId] = active;
        else delete typingByConv[convId];
        return { typingByConv };
      });
      scheduleTypingExpiry(convId);
    }, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    typingTimers.set(convId, timer);
  }

  const applyRealtimeEvent = (eventObj: Record<string, unknown>) => {
    const evType = String(eventObj.type || "");
    const payload = (eventObj.payload && typeof eventObj.payload === "object"
      ? eventObj.payload
      : {}) as Record<string, unknown>;

    const projected = payload.conversation && typeof payload.conversation === "object"
      ? payload.conversation as Record<string, unknown> : undefined;
    const message = payload.message && typeof payload.message === "object"
      ? payload.message as Record<string, unknown> : undefined;
    const changedId = String(eventObj.conversationId || payload.conversationId || projected?.id || message?.conversationId || "");
    // Validate the envelope and nested DTOs before looking up a room or
    // accepting member details. A nested-only replay must respect revocation.
    if ([payload.conversationId, projected?.id, message?.conversationId,
      eventObj.targetType === "conversation" ? eventObj.targetId : undefined,
    ].some((id) => id && id !== changedId)) return;
    if (evType === "conversation.member_added" || evType === "conversation.member_removed") {
      const userId = payload.userId || eventObj.targetId;
      const memberId = (payload.member as Record<string, unknown> | undefined)?.id;
      if (!changedId || typeof userId !== "string" || !userId ||
          (eventObj.targetId && eventObj.targetId !== userId) || (memberId && memberId !== userId)) return;
      if (userId === get().currentUser?.id) {
        if (evType === "conversation.member_removed") {
          removeConversation(changedId);
          return;
        }
        if (!get().conversations[changedId]?.memberIds.includes(userId)) {
          void get().bootstrapWorkspace();
          return;
        }
      }
    }
    if (changedId && revokedConversations.has(changedId)) return;
    if (evType === "card.updated") {
      const cardId = typeof payload.cardId === "string" ? payload.cardId : "";
      const revision = payload.revision;
      if (!cardId || !Number.isSafeInteger(revision) || Number(revision) < 1) return;
      // The event is an invalidation summary, never an authorized card document.
      set((state) => ({ cardRevisions: {
        ...state.cardRevisions, [cardId]: Math.max(Number(revision), state.cardRevisions[cardId] || 0),
      } }));
      return;
    }
    if (evType === "workspace.member_joined" || evType === "workspace.member_updated") {
      const m = (payload.member || payload) as Record<string, unknown>;
      const id = String(m.id || payload.userId || eventObj.targetId || "");
      if (id) {
        set((s) => {
          const nextMembers = { ...s.members };
          upsertRawMemberRecord(nextMembers, { ...m, id });
          const updatedMember = nextMembers[id];
          let nextConversations = s.conversations;
          if (updatedMember) {
            let changed = false;
            const patchedConvs: Record<string, V1Conversation> = { ...s.conversations };
            for (const [cid, conv] of Object.entries(s.conversations)) {
              if (
                conv.kind === "direct" &&
                conv.memberIds.includes(id) &&
                id !== s.currentUser?.id
              ) {
                patchedConvs[cid] = {
                  ...conv,
                  title: updatedMember.displayName || conv.title,
                  avatarUrl: updatedMember.avatarUrl,
                };
                changed = true;
              }
            }
            if (changed) nextConversations = patchedConvs;
          }
          return {
            members: nextMembers,
            conversations: nextConversations,
            currentUser:
              s.currentUser?.id === id && updatedMember
                ? { ...s.currentUser, ...updatedMember }
                : s.currentUser,
          };
        });
      }
      return;
    }

    if (evType === "emote.library.updated") {
      void useEmoteStore.getState().refreshLibrary(false);
      return;
    }

    if (evType === "workspace.announcement_updated") {
      const nextAnn = parseRawSystemAnnouncement(payload.announcement ?? payload);
      set((s) => {
        if (!nextAnn || !nextAnn.enabled) {
          return { systemAnnouncement: null };
        }
        const prevAckedId = String(s.userPreferences?.ackAnnouncementId || "");
        const shouldShow =
          nextAnn.displayMode === "always" || !prevAckedId || prevAckedId !== nextAnn.id;
        return {
          systemAnnouncement: { ...nextAnn, shouldShow },
        };
      });
      return;
    }

    if (evType === "conversation.notification_updated") {
      const viewer = get().currentUser?.id;
      const recipient = payload.userId || eventObj.targetId || eventObj.actorId;
      if (!viewer || viewer !== recipient || (eventObj.actorId && eventObj.actorId !== viewer) ||
        (eventObj.targetType === "user" && eventObj.targetId !== viewer)) return;
      const summary = (payload.conversation || {}) as Record<string, unknown>;
      const id = String(summary.id || changedId);
      const level = parseNotificationLevel(summary.notificationLevel ?? payload.notificationLevel ?? payload.level);
      if (!level || !id || (changedId && id !== changedId) || !get().conversations[id]) return;
      const pending = notificationWrites.get(id);
      if (pending && ((pending.submitted === level && pending.desired !== level) ||
          (pending.confirmed === level && pending.submitted !== level))) {
        // The previous confirmation can arrive on either side of the HTTP response.
        pending.confirmed = level;
      } else {
        notificationWrites.delete(id);
        showNotificationLevel(id, level);
      }
      return;
    }

    if (evType === "conversation.read") {
      const convId = String(payload.conversationId || eventObj.conversationId || "");
      const readerId = String(payload.userId || eventObj.actorId || "");
      const readAt = String(payload.readAt || payload.lastReadAt || eventObj.createdAt || "");
      if (!convId || !readerId) return;
      if (readerId === get().currentUser?.id) {
        applyReadProjection(convId, readAt ? { ...payload, readAt } : payload);
        return;
      }
      if (!readAt) return;
      const readMs = Date.parse(readAt);
      if (!Number.isFinite(readMs)) return;

      set((s) => {
        const prevConv = s.conversations[convId];
        const prevPeerMs = prevConv?.peerLastReadAt ? Date.parse(prevConv.peerLastReadAt) : 0;
        const nextPeerLastReadAt =
          !Number.isFinite(prevPeerMs) || readMs > prevPeerMs
            ? readAt
            : prevConv?.peerLastReadAt;

        const existingMsgs = s.messagesByConv[convId] || [];
        let msgChanged = false;
        const nextMsgs = existingMsgs.map((msg) => {
          if (
            s.currentUser?.id &&
            msg.senderId === s.currentUser.id &&
            msg.status === "sent"
          ) {
            const mMs = Date.parse(msg.createdAt);
            if (Number.isFinite(mMs) && mMs <= readMs) {
              msgChanged = true;
              return { ...msg, status: "read" as const };
            }
          }
          return msg;
        });

        if (!prevConv && !msgChanged) return s;
        return {
          ...(msgChanged
            ? {
                messagesByConv: {
                  ...s.messagesByConv,
                  [convId]: nextMsgs,
                },
              }
            : {}),
          ...(prevConv
            ? {
                conversations: {
                  ...s.conversations,
                  [convId]: {
                    ...prevConv,
                    peerLastReadAt: nextPeerLastReadAt,
                  },
                },
              }
            : {}),
        };
      });
      return;
    }

    if (evType === "conversation.typing") {
      const convId = String(payload.conversationId || eventObj.conversationId || "");
      const typerId = String(payload.userId || eventObj.actorId || "");
      if (!convId || !typerId) return;
      if (get().currentUser?.id && typerId === get().currentUser?.id) return;

      const parsedExpires = Date.parse(String(payload.expiresAt || ""));
      const expiresAt = Number.isFinite(parsedExpires) ? parsedExpires : Date.now() + 5000;
      const now = Date.now();
      if (expiresAt <= now) return;

      const kind: "human" | "bot" =
        payload.kind === "bot" || get().members[typerId]?.role === "bot" ? "bot" : "human";
      const state: "typing" | "thinking" =
        payload.state === "thinking" ? "thinking" : "typing";
      const displayName = String(
        payload.displayName ||
          get().members[typerId]?.displayName ||
          (kind === "bot" ? "机器人" : "对方")
      );

      set((s) => {
        const currentList = (s.typingByConv[convId] || []).filter(
          (entry) => entry.expiresAt > now && entry.userId !== typerId
        );
        return {
          typingByConv: {
            ...s.typingByConv,
            [convId]: [
              ...currentList,
              { userId: typerId, displayName, kind, state, expiresAt },
            ],
          },
        };
      });

      scheduleTypingExpiry(convId);
      return;
    }

    if (evType === "conversation.created" || evType === "conversation.updated") {
      const c = { ...payload, ...projected };
      const convId = changedId;
      if (!convId) return;
      set((s) => {
        const exists = Boolean(s.conversations[convId]);
        const prev = s.conversations[convId];
        const nextMembers = { ...s.members };
        const metadata = conversationMetadata(c, nextMembers, s.currentUser?.id, prev, notificationWrites.has(convId));
        const { kind, peerLastReadAt } = metadata;
        const nextConv: V1Conversation = {
          id: convId,
          ...metadata,
          ...readConversationUnread(c, prev),
          pinnedMessageIds: prev?.pinnedMessageIds || [],
          lastMessageId: c.lastMessageId ? String(c.lastMessageId) : prev?.lastMessageId,
          lastMessageText: c.lastMessagePlainText
            ? formatConversationPreviewText(String(c.lastMessagePlainText))
            : prev?.lastMessageText,
          lastMessageAt: c.lastMessageAt
            ? String(c.lastMessageAt)
            : prev?.lastMessageAt,
          lastMessageSenderId: c.lastMessageSenderId
            ? String(c.lastMessageSenderId)
            : prev?.lastMessageSenderId,
          lastMessageSenderName: c.lastMessageSenderName
            ? sanitizePublicMemberLabel(String(c.lastMessageSenderName), "成员")
            : prev?.lastMessageSenderName,
        };

        let nextMessagesByConv = s.messagesByConv;
        if (Array.isArray(c.latestMessages) && c.latestMessages.length > 0) {
          const incoming = (c.latestMessages as Array<Record<string, unknown>>)
            .filter((m) => m?.id && (!m.conversationId || m.conversationId === convId))
            .map((m) => {
              const mappedMsg = mapRawMessage(convId, m, nextMembers, {
                currentUserId: s.currentUser?.id,
                convKind: kind,
                peerLastReadAt,
              });
              backfillMemberFromMessage(nextMembers, mappedMsg);
              return redactRecalled(mappedMsg, s.recalledMessageIds);
            });
          const existing = s.messagesByConv[convId] || [];
          if (existing.length === 0) {
            nextMessagesByConv = { ...s.messagesByConv, [convId]: incoming };
          } else {
            let merged = [...existing];
            for (const msg of incoming) {
              const idx = merged.findIndex(
                (item) =>
                  item.id === msg.id ||
                  (msg.clientMessageId && item.senderId === msg.senderId && item.clientMessageId === msg.clientMessageId)
              );
              if (idx >= 0) {
                const prior = merged[idx];
                if (prior.hiddenByCurrentUser || prior.recalledAt) continue;
                const resolvedStatus =
                  s.currentUser?.id && msg.senderId === s.currentUser.id
                    ? computeOwnMessageStatus(kind, peerLastReadAt, msg.createdAt)
                    : ("read" as const);
                merged[idx] = {
                  ...withNewerEdit(msg, prior), status: resolvedStatus, creationSeq: msg.creationSeq ?? prior.creationSeq,
                  ...(prior.forwarded && !msg.recalledAt && { forwarded: true }),
                };
              } else {
                merged = insertReceivedMessage(merged, msg);
              }
            }
            nextMessagesByConv = { ...s.messagesByConv, [convId]: merged };
          }
          // Go's event projection has latestMessages but no lastMessageId.
          // Do not wait for an already-present message to be delivered again.
          const tail = nextMessagesByConv[convId]?.at(-1);
          if (tail && !tail.hiddenByCurrentUser && !c.lastMessageId &&
              (!nextConv.lastMessageAt || nextConv.lastMessageId === tail.id ||
                Date.parse(tail.createdAt) >= Date.parse(nextConv.lastMessageAt))) {
            nextConv.lastMessageId = tail.id;
            nextConv.lastMessageText = formatConversationPreviewText(tail.plainText);
            nextConv.lastMessageAt = tail.createdAt;
            nextConv.lastMessageSenderId = tail.senderId;
            nextConv.lastMessageSenderName = tail.senderName;
          }
        }

        const live = s.liveIncomingIdsByConv[convId] || [];
        const remaining = remainingLiveIds(live, nextMessagesByConv[convId] || [], prev, nextConv);
        return {
          members: nextMembers,
          messagesByConv: nextMessagesByConv,
          liveIncomingIdsByConv: remaining === live ? s.liveIncomingIdsByConv
            : { ...s.liveIncomingIdsByConv, [convId]: remaining },
          conversations: { ...s.conversations, [convId]: protectSummary(
            summaryFromLatestEdit(nextConv, nextMessagesByConv[convId] || []), prev,
            nextMessagesByConv[convId] || [], s.recalledMessageIds,
          ) },
          conversationOrder: exists ? s.conversationOrder : [convId, ...s.conversationOrder],
        };
      });
      return;
    }

    if (
      evType === "message.created" ||
      evType === "message.recalled" ||
      evType === "message.edited"
    ) {
      const rawMsg = message ?? {};
      const convId = changedId;
      if (rawMsg.topicId || (convId && revokedConversations.has(convId))) return;
      if (evType === "message.recalled" || rawMsg.recalledAt) {
        const id = String(payload.messageId || eventObj.targetId || rawMsg.id || "");
        if (id) applyMessageRecall(id, convId, String(rawMsg.recalledAt || eventObj.createdAt || new Date().toISOString()),
          rawMsg, (payload.conversation || {}) as Record<string, unknown>);
        return;
      }
      if (!convId || !rawMsg.id || get().recalledMessageIds.has(String(rawMsg.id)) ||
        (rawMsg.threadRootId && rawMsg.alsoSendToChannel === false)) return;
      const stateSnap = get();
      const snapConv = stateSnap.conversations[convId];
      const nextMembers = { ...stateSnap.members };
      const metadata = !projected && snapConv ? snapConv
        : conversationMetadata(projected ?? {}, nextMembers, stateSnap.currentUser?.id, snapConv, notificationWrites.has(convId));
      const messageData = evType === "message.created" && rawMsg.creationSeq == null
        ? { ...rawMsg, creationSeq: eventObj.seq } : rawMsg;
      const mapped = redactRecalled(mapRawMessage(convId, messageData, nextMembers, {
        currentUserId: stateSnap.currentUser?.id,
        convKind: metadata.kind,
        peerLastReadAt: metadata.peerLastReadAt,
      }), stateSnap.recalledMessageIds);
      const isSystemMessage =
        mapped.kind === "system" || String(rawMsg.kind || "") === "system";
      set((s) => {
        const prevConv = s.conversations[convId];
        const isOwn = Boolean(s.currentUser?.id && mapped.senderId === s.currentUser.id);
        let nextPeerLastReadAt = metadata.peerLastReadAt;
        if (evType === "message.created" && !isOwn && !isSystemMessage) {
          const msgMs = Date.parse(mapped.createdAt);
          const prevMs = nextPeerLastReadAt ? Date.parse(nextPeerLastReadAt) : 0;
          if (Number.isFinite(msgMs) && (!Number.isFinite(prevMs) || msgMs > prevMs)) {
            nextPeerLastReadAt = mapped.createdAt;
          }
        }

        const resolvedMappedStatus: V1Message["status"] = isOwn
          ? computeOwnMessageStatus(metadata.kind, nextPeerLastReadAt, mapped.createdAt)
          : "read";

        const existing = s.messagesByConv[convId] || [];
        const matchIndex = existing.findIndex(
          (item) =>
            item.id === mapped.id ||
            (mapped.clientMessageId && item.senderId === mapped.senderId &&
              item.clientMessageId === mapped.clientMessageId)
        );
        const alreadyExisted = matchIndex >= 0;
        if (!alreadyExisted && evType !== "message.created" && prevConv?.lastMessageId !== mapped.id) {
          // An edit outside the loaded page can still change this viewer's badge.
          const projection = unreadProjection(projected, prevConv);
          if (!prevConv || !projection) return s;
          const unread = readConversationUnread(projection, prevConv);
          const live = s.liveIncomingIdsByConv[convId] || [];
          const remaining = remainingLiveIds(live, existing, prevConv, unread);
          return {
            members: nextMembers,
            conversations: { ...s.conversations, [convId]: { ...prevConv, ...metadata, ...unread } },
            liveIncomingIdsByConv: remaining === live ? s.liveIncomingIdsByConv
              : { ...s.liveIncomingIdsByConv, [convId]: remaining },
          };
        }
        const prior = existing[matchIndex];
        if (prior && (prior.hiddenByCurrentUser || prior.recalledAt ||
          (evType === "message.created" && (prior.editedAt || prior.editedLocally)) ||
          compareEditRevision(mapped.editedAt, prior.editedAt) < 0)) return s;

        let nextList = alreadyExisted
          ? existing.map((item, idx) =>
              idx === matchIndex
                ? {
                    ...item,
                    ...mapped,
                    editedLocally: false,
                    // A matching sparse edit carries a preview only. Never
                    // promote its summary to the source for the next edit.
                    blocks: mapped.blocks ?? (mapped.editedAt && !compareEditRevision(mapped.editedAt, item.editedAt)
                      ? item.blocks : undefined),
                    reactions:
                      rawMsg.reactions !== undefined ? mapped.reactions : item.reactions,
                    hiddenByCurrentUser: rawMsg.hiddenByCurrentUser !== undefined
                      ? mapped.hiddenByCurrentUser : item.hiddenByCurrentUser,
                    creationSeq: mapped.creationSeq ?? item.creationSeq,
                    attachments: mapped.attachments || item.attachments,
                    threadReplyCount:
                      rawMsg.threadReplyCount !== undefined || rawMsg.replyCount !== undefined
                        ? mapped.threadReplyCount
                        : item.threadReplyCount,
                    replyToId: mapped.replyToId || item.replyToId,
                    senderAvatarUrl: mapped.senderAvatarUrl || item.senderAvatarUrl,
                    status: item.status === "read" ? "read" : resolvedMappedStatus,
                  }
                : item
            )
          : evType === "message.created" ? insertReceivedMessage(existing, {
              ...mapped, status: resolvedMappedStatus,
            }) : existing;

        if (evType === "message.created" && !isOwn && !isSystemMessage && nextPeerLastReadAt) {
          const peerMs = Date.parse(nextPeerLastReadAt);
          if (Number.isFinite(peerMs)) {
            nextList = nextList.map((item) => {
              if (
                s.currentUser?.id &&
                item.senderId === s.currentUser.id &&
                item.status === "sent" &&
                Date.parse(item.createdAt) <= peerMs
              ) {
                return { ...item, status: "read" as const };
              }
              return item;
            });
          }
        }

        const previousLive = s.liveIncomingIdsByConv[convId] || [];
        const projection = unreadProjection(projected, prevConv);
        const serverProjection = readConversationUnread(projection, prevConv);
        const readSequence = serverProjection.lastReadSeq ?? -1;
        const live = remainingLiveIds(previousLive, nextList, prevConv, serverProjection);
        // A group notice can carry a viewer count and first-unread ID before
        // that row itself arrives. Its later sparse event must not add it again.
        const arrived = evType === "message.created" && !alreadyExisted && prevConv?.firstUnreadMessageId !== mapped.id &&
          prevConv?.lastMessageId !== mapped.id && prevConv?.lastReadMessageId !== mapped.id &&
          unreadMessage(mapped, s.currentUser?.id) && !live.includes(mapped.id) &&
          projection?.unreadCount !== 0 && (mapped.creationSeq ?? Infinity) > readSequence;
        const wasUnread = prior && prevConv?.unreadCount > 0 && unreadMessage(prior, s.currentUser?.id) &&
          (prior.creationSeq !== undefined && readSequence >= 0 ? prior.creationSeq > readSequence
            : live.includes(mapped.id) || prevConv.firstUnreadMessageId === mapped.id);
        const removed = wasUnread && mapped.hiddenByCurrentUser;
        const nextLive = arrived ? [...live, mapped.id]
          : removed ? live.filter((id) => id !== mapped.id) : live;
        const group = metadata.kind === "group";
        let mentionDelta = 0;
        if (projection?.mentionCount === undefined && (arrived || wasUnread)) {
          const updated = prior ? nextList[matchIndex] : mapped;
          if (!updated.hiddenByCurrentUser && messageMentionsCurrentUser(updated, s.currentUser?.id, group)) mentionDelta++;
          if (wasUnread && messageMentionsCurrentUser(prior, s.currentUser?.id, group)) mentionDelta--;
        }
        const nextUnread = readConversationUnread(projection, prevConv, {
          unreadDelta: Number(arrived) - (removed ? 1 : 0), mentionDelta,
        });
        if (removed && nextUnread.firstUnreadMessageId === mapped.id) nextUnread.firstUnreadMessageId = nextLive[0] ?? null;
        if (arrived && !prevConv?.unreadCount && !nextUnread.firstUnreadMessageId) nextUnread.firstUnreadMessageId = mapped.id;

        const matchedId = existing[matchIndex]?.id || mapped.id;
        const previousTail = existing.at(-1);
        const older = previousTail?.creationSeq !== undefined && mapped.creationSeq !== undefined
          ? mapped.creationSeq < previousTail.creationSeq
          : Boolean(prevConv?.lastMessageAt && !prevConv.lastMessageId?.startsWith("opt_") &&
            Date.parse(mapped.createdAt) < Date.parse(prevConv.lastMessageAt));
        const promote = evType === "message.created" && !alreadyExisted && !older &&
          prevConv?.lastMessageId !== mapped.id && prevConv?.lastReadMessageId !== mapped.id &&
          !mapped.hiddenByCurrentUser;
        const isLatestInConv = !mapped.hiddenByCurrentUser && (promote ||
          (prevConv && isSummaryMessage(prevConv, existing, matchedId)));

        const summaryText = formatConversationPreviewText(mapped.plainText);
        const nextSenderId = mapped.senderId;
        const nextSenderName = mapped.senderName;

        const nextConv: V1Conversation = prevConv
          ? {
              ...prevConv,
              ...metadata,
              lastMessageId: isLatestInConv ? mapped.id : prevConv.lastMessageId,
              lastMessageText: isLatestInConv
                ? summaryText
                : prevConv.lastMessageText,
              lastMessageAt: isLatestInConv && evType === "message.created"
                ? mapped.createdAt
                : prevConv.lastMessageAt,
              lastMessageSenderId: isLatestInConv
                ? nextSenderId
                : prevConv.lastMessageSenderId,
              lastMessageSenderName: isLatestInConv
                ? nextSenderName
                : prevConv.lastMessageSenderName,
              ...nextUnread,
              peerLastReadAt: nextPeerLastReadAt,
            }
          : {
              id: convId,
              ...metadata,
              ...nextUnread,
              pinnedMessageIds: [],
              lastMessageId: mapped.id,
              lastMessageText: summaryText,
              lastMessageAt: mapped.createdAt,
              lastMessageSenderId: nextSenderId,
              lastMessageSenderName: nextSenderName,
              peerLastReadAt: nextPeerLastReadAt,
            };

        backfillMemberFromMessage(nextMembers, mapped);

        let nextTypingByConv = s.typingByConv;
        if (evType === "message.created" && s.typingByConv[convId]?.length) {
          const remaining = s.typingByConv[convId].filter(
            (t) => t.userId !== mapped.senderId
          );
          if (remaining.length !== s.typingByConv[convId].length) {
            nextTypingByConv = { ...s.typingByConv };
            if (remaining.length === 0) {
              delete nextTypingByConv[convId];
            } else {
              nextTypingByConv[convId] = remaining;
            }
          }
        }

        return {
          members: nextMembers,
          typingByConv: nextTypingByConv,
          messagesByConv: {
            ...s.messagesByConv,
            [convId]: nextList,
          },
          liveIncomingIdsByConv: nextLive === previousLive ? s.liveIncomingIdsByConv
            : { ...s.liveIncomingIdsByConv, [convId]: nextLive },
          conversations: {
            ...s.conversations,
            [convId]: nextConv,
          },
          conversationOrder:
            promote
              ? [convId, ...s.conversationOrder.filter((id) => id !== convId)]
              : prevConv
                ? s.conversationOrder
                : [convId, ...s.conversationOrder],
        };
      });
      return;
    }

    if (evType === "reaction.added" || evType === "reaction.removed") {
      const msgId = String(payload.messageId || eventObj.targetId || "");
      const convId = String(payload.conversationId || eventObj.conversationId || "");
      if (!msgId || !convId) return;
      const nextReactions = mapRawReactions(payload.reactions);
      set((s) => ({
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: (s.messagesByConv[convId] || []).map((m) =>
            m.id === msgId ? { ...m, reactions: nextReactions } : m
          ),
        },
      }));
      return;
    }

    if (evType === "conversation.member_added") {
      const convId = changedId;
      const userId = String(payload.userId || eventObj.targetId || "");
      if (!convId || !userId) return;
      set((s) => {
        const prevConv = s.conversations[convId];
        const nextMembers = { ...s.members };
        if (payload.member && typeof payload.member === "object") {
          upsertRawMemberRecord(nextMembers, payload.member as Record<string, unknown>);
        }
        if (!prevConv) {
          return { members: nextMembers };
        }
        const nextMemberIds = prevConv.memberIds.includes(userId)
          ? prevConv.memberIds
          : [...prevConv.memberIds, userId];
        return {
          members: nextMembers,
          conversations: {
            ...s.conversations,
            [convId]: { ...prevConv, memberIds: nextMemberIds },
          },
        };
      });
      return;
    }

    if (evType === "conversation.member_removed") {
      const convId = changedId;
      const userId = String(payload.userId || eventObj.targetId || "");
      if (!convId || !userId) return;
      set((s) => {
        const prevConv = s.conversations[convId];
        if (!prevConv) return s;
        return {
          conversations: {
            ...s.conversations,
            [convId]: {
              ...prevConv,
              memberIds: prevConv.memberIds.filter((id) => id !== userId),
            },
          },
        };
      });
      return;
    }

    if (evType === "message.pinned" || evType === "message.unpinned") {
      const convId = String(payload.conversationId || eventObj.conversationId || "");
      const msgId = String(payload.messageId || eventObj.targetId || "");
      pinWrites.receive(convId, msgId, evType === "message.pinned", Number(eventObj.seq));
    }
  };

  // The optimistic row owns the retry payload. Reusing it also preserves the
  // original mention targets when a participant changes their name mid-send.
  async function deliverWorkspaceMessage(message: V1Message) {
    const { sessionEpoch } = get();
    const { conversationId, clientMessageId, attachments, replyToId, plainText, senderId } = message;
    const blocks: Array<Record<string, unknown>> = (message.blocks || []).map((block) =>
      block.type === "emote_collection" ? { type: block.type, shareId: block.shareId } : block
    );
    for (const file of attachments || []) {
      if (file.id) blocks.push({ type: "attachment", attachmentId: file.id });
    }
    try {
      const res = await apiV1.sendMessage(conversationId, plainText, {
        replyToMessageId: replyToId,
        clientMessageId,
        attachmentIds: attachments?.map((a) => a.id),
        blocks,
      });
      const state = get();
      const conv = state.conversations[conversationId];
      if (state.sessionEpoch !== sessionEpoch || !conv) return false;
      const list = state.messagesByConv[conversationId] || [];
      const index = list.findIndex((m) => m.id === message.id);
      // Realtime may have replaced this row with the canonical message already.
      if (index === -1) {
        return list.some((row) => row.senderId === senderId && row.clientMessageId === clientMessageId);
      }
      const raw = res.message as Record<string, unknown> | undefined;
      if (!raw?.id) throw new Error("未收到消息确认，请重试");
      const mapped = mapRawMessage(conversationId, raw, state.members, {
        currentUserId: senderId,
        convKind: conv.kind,
        peerLastReadAt: conv.peerLastReadAt,
      });
      const confirmed = redactRecalled({
        ...mapped,
        clientMessageId,
        senderId,
        senderName: state.currentUser?.displayName || message.senderName,
        plainText: mapped.plainText || plainText,
        blocks: mapped.blocks || message.blocks,
        replyToId: mapped.replyToId || replyToId,
        attachments: mapped.attachments || attachments,
        status: computeOwnMessageStatus(conv.kind, conv.peerLastReadAt, mapped.createdAt),
      }, state.recalledMessageIds);
      const duplicate = list.some((m) => m.id === confirmed.id);
      set({
        messagesByConv: {
          ...state.messagesByConv,
          [conversationId]: duplicate
            ? list.filter((m) => m.id !== message.id)
            : list.map((m) => m.id === message.id ? confirmed : m),
        },
        ...(!duplicate && index === list.length - 1 ? {
          conversations: {
            ...state.conversations,
            [conversationId]: {
              ...conv,
              lastMessageId: confirmed.id,
              lastMessageText: formatConversationPreviewText(confirmed.plainText),
              lastMessageAt: confirmed.createdAt,
            },
          },
        } : {}),
      });
      return true;
    } catch (err) {
      const state = get();
      const list = state.messagesByConv[conversationId] || [];
      if (state.sessionEpoch !== sessionEpoch || !state.conversations[conversationId] ||
          !list.some((m) => m.id === message.id)) return false;
      set({
        messagesByConv: {
          ...state.messagesByConv,
          [conversationId]: list.map((m) => m.id === message.id ? { ...m, status: "failed" } : m),
        },
      });
      useEmoteStore.getState().showToast(err instanceof Error ? err.message : "发送消息失败，请稍后重试");
      return false;
    }
  }

  async function queueWorkspaceMessage(
    conversationId: string,
    plainText: string,
    blocks: V1MessageBlock[],
    replyToId?: string,
    attachments?: V1MessageAttachment[]
  ) {
    const state = get();
    const user = state.currentUser;
    const conv = state.conversations[conversationId];
    if (!user || !conv) return false;
    const clientMessageId = `cli_${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    const message: V1Message = {
      id: `opt_${clientMessageId}`,
      clientMessageId,
      conversationId,
      senderId: user.id,
      senderName: user.displayName,
      plainText,
      blocks: blocks.length ? blocks : undefined,
      attachments,
      replyToId,
      createdAt,
      status: state.isPreviewMode
        ? computeOwnMessageStatus(conv.kind, conv.peerLastReadAt, createdAt)
        : "sending",
      reactions: {},
    };
    set({
      messagesByConv: {
        ...state.messagesByConv,
        [conversationId]: [...(state.messagesByConv[conversationId] || []), message],
      },
      conversationOrder: [conversationId, ...state.conversationOrder.filter((id) => id !== conversationId)],
      conversations: {
        ...state.conversations,
        [conversationId]: {
          ...conv,
          lastMessageId: message.id,
          lastMessageText: formatConversationPreviewText(plainText),
          lastMessageAt: createdAt,
          lastMessageSenderId: user.id,
          lastMessageSenderName: user.displayName,
        },
      },
    });
    return state.isPreviewMode || deliverWorkspaceMessage(message);
  }

  return {
    ...newWorkspaceSession(0),
    applyRealtimeEvent,

    p2pSessionEpoch: 0,
    p2pRoom: null,
    pendingP2PInvite: null,
    cancelP2PInvite,
    p2pAesKey: null,
    p2pMessages: [],
    p2pDraft: "",

    bootstrapWorkspace: async () => {
      const revision = ++bootstrapRevision;
      const pinBaseline = pinWrites.capture();
      const baseline = get().messagesByConv;
      const initialConversations = get().conversations;
      if (
        import.meta.env.DEV &&
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).get("preview") === "1"
      ) {
        const fixture = buildDevPreviewFixture();
        set({
          ...resetWorkspaceSession(),
          isPreviewMode: true,
          authStatus: "authenticated",
          workspaceAvailability: "ready",
          workspaceStatusMessage: null,
          connectionStatus: "connected",
          currentUser: fixture.currentUser,
          quotaUsedBytes: fixture.quotaUsedBytes,
          quotaLimitBytes: fixture.quotaLimitBytes,
          members: fixture.members,
          conversations: fixture.conversations,
          conversationOrder: fixture.conversationOrder,
          conversationEntry: null,
          liveIncomingIdsByConv: {},
          messagesByConv: fixture.messagesByConv,
          activeConversationId: fixture.activeConversationId,
          threadsByRootId: fixture.threadsByRootId,
          drafts: fixture.drafts,
        });
        return;
      }

      const finishSnapshot = workspaceReconnect?.trackSnapshot();
      try {
        const raw = await apiV1.getBootstrap();
        if (revision !== bootstrapRevision) return;
        const parsed = parseBootstrapPayload(raw);
        if (!parsed.workspaceEnabled) {
          endWorkspaceSession("disabled", "共享空间暂未开启，仍可使用私密直连。");
          return;
        }
        if (!parsed.currentUser) {
          endWorkspaceSession("ready");
          return;
        }

        const userId = parsed.currentUser.id;
        const sameActor = !get().isPreviewMode && get().currentUser?.id === userId;
        // A temporary credential failure can leave a guest in the same private
        // room. Never carry that room across a verified change of account.
        const previousActor = get().currentUser?.id ?? privateRoomAccount;
        if (previousActor && previousActor !== userId) get().leaveP2PRoom();
        if (!sameActor && get().currentUser) set(resetWorkspaceSession());
        // In-memory drafts may have changed since the refresh started.
        const restore = sameActor ? null : Promise.all([
          loadWorkspaceDrafts(userId),
          loadWorkspaceScrolls(userId),
        ]);

        const hasSavedConv = Object.values(parsed.conversations).some((c) => c.kind === "saved");
        if (!hasSavedConv) {
          try {
            const savedRes = await apiV1.ensureSavedConversation(userId);
            if (savedRes.conversationId && !parsed.conversations[savedRes.conversationId]) {
              parsed.conversations[savedRes.conversationId] = {
                id: savedRes.conversationId,
                kind: "saved",
                title: "我的收藏",
                unreadCount: 0,
                mentionCount: 0,
                pinnedMessageIds: [],
                memberIds: [parsed.currentUser.id],
              };
              parsed.conversationOrder.unshift(savedRes.conversationId);
              parsed.messagesByConv[savedRes.conversationId] = [];
            }
          } catch (error) {
            if (error instanceof ApiClientError && error.status === 401) throw error;
          }
          if (revision !== bootstrapRevision) return;
        }

        let userPreferences = parsed.userPreferences;
        let pinnedConversationIds = parsed.pinnedConversationIds;
        if (!parsed.hasEmbeddedPreferences) {
          try {
            const prefRes = await apiV1.getPreferences(userId);
            if (prefRes.preferences && typeof prefRes.preferences === "object") {
              userPreferences = prefRes.preferences;
              if (Array.isArray(prefRes.preferences.pinnedConversationIds)) {
                pinnedConversationIds = prefRes.preferences.pinnedConversationIds
                  .map(String)
                  .filter(Boolean);
              }
            }
          } catch (error) {
            if (error instanceof ApiClientError && error.status === 401) throw error;
          }
        }

        const restored = await restore;
        if (revision !== bootstrapRevision) return;
        const prevState = get();
        if (sameActor && workspaceReconnect) {
          // Never interpret a conversation created during this request as revoked.
          const missedConversation = initialConversations !== prevState.conversations &&
            Object.keys(prevState.conversations).some((id) =>
              !Object.hasOwn(initialConversations, id) && !Object.hasOwn(parsed.conversations, id));
          if (missedConversation && finishSnapshot) return;
          const recovery = workspaceReconnect.refreshIfBehind(parsed.eventCursor, missedConversation);
          if (recovery) return recovery;
        }
        const [drafts, scrollTops] = restored ?? [prevState.drafts, prevState.scrollTops];
        const currentActive = sameActor ? prevState.activeConversationId : lastConversationFor(userId);
        const firstConvId =
          currentActive && parsed.conversations[currentActive]
            ? currentActive
            : parsed.conversationOrder[0] || null;

        const mergedMessagesByConv: Record<string, V1Message[]> = {};
        const historyGapsByConv: WorkspaceState["historyGapsByConv"] = {};
        const liveIncomingIdsByConv: WorkspaceState["liveIncomingIdsByConv"] = {};
        for (const convId of Object.keys(parsed.conversations)) {
          const incoming = (parsed.messagesByConv[convId] || []).map((row) => redactRecalled(row, prevState.recalledMessageIds));
          parsed.conversations[convId] = protectSummary(
            parsed.conversations[convId], sameActor ? prevState.conversations[convId] : undefined, incoming, prevState.recalledMessageIds,
          );
          const existing =
            sameActor
              ? prevState.messagesByConv[convId] || []
              : [];
          const history = reconcileSnapshot(
            existing, prevState.historyGapsByConv[convId] || [], incoming, sameActor ? baseline[convId] || [] : [],
          );
          mergedMessagesByConv[convId] = history.messages;
          parsed.conversations[convId] = summaryFromLatestEdit(parsed.conversations[convId], history.messages);
          if (history.gaps.length) historyGapsByConv[convId] = history.gaps;
          if (sameActor && parsed.conversations[convId].unreadCount > 0 && prevState.liveIncomingIdsByConv[convId]?.length) {
            liveIncomingIdsByConv[convId] = prevState.liveIncomingIdsByConv[convId];
          }
        }

        const previousEntry = sameActor && prevState.conversationEntry?.conversationId === firstConvId
          ? prevState.conversationEntry : null;
        const conversationEntry = firstConvId ? previousEntry ?? {
          ...readConversationUnread(undefined, parsed.conversations[firstConvId]),
          conversationId: firstConvId,
          revision: (prevState.conversationEntry?.revision || 0) + 1,
          history: "loading" as const,
          incomingAtEntry: liveIncomingIdsByConv[firstConvId] || [],
          lastMessageAt: parsed.conversations[firstConvId]?.lastMessageAt,
        } : null;

        signOutTarget = undefined;
        ({ userPreferences, pinnedConversationIds } = pinWrites.reconcile(
          sameActor ? pinBaseline : undefined, parsed.conversations, { userPreferences, pinnedConversationIds },
        ));
        if (sameActor) pruneRemovedConversations(parsed.conversations);
        for (const id of parsed.conversationOrder) revokedConversations.delete(id);
        set({
          isPreviewMode: false,
          logoutWarning: null,
          authStatus: "authenticated",
          workspaceAvailability: "ready",
          workspaceStatusMessage: null,
          connectionStatus: "connected",
          currentUser: parsed.currentUser,
          boundEmail: parsed.boundEmail,
          systemAnnouncement: parsed.systemAnnouncement,
          dismissedAnnouncementKey:
            prevState.authStatus === "authenticated" &&
            prevState.currentUser?.id === parsed.currentUser.id
              ? prevState.dismissedAnnouncementKey
              : null,
          quotaUsedBytes: parsed.quotaUsedBytes,
          quotaLimitBytes: parsed.quotaLimitBytes,
          members: parsed.members,
          conversations: parsed.conversations,
          conversationOrder: parsed.conversationOrder,
          pinnedConversationIds,
          userPreferences,
          messagesByConv: mergedMessagesByConv,
          historyGapsByConv,
          activeConversationId: firstConvId,
          conversationEntry,
          liveIncomingIdsByConv,
          drafts: visibleEntries(drafts, parsed.conversations),
          scrollTops: visibleEntries(scrollTops, parsed.conversations),
        });

        if (get().p2pAesKey) privateRoomAccount = userId;
        rememberConversation(get());
        useEmoteStore.getState().hydrateTabOrderFromPreferences(userPreferences.emoteTabOrder);
        useDisplayPrefsStore.getState().hydrateFromAccountPreferences(userPreferences);
        connectWorkspaceRealtime(userId, parsed.eventCursor);
        void setWorkspaceSyncCursor(userId, parsed.eventCursor);
        void useEmoteStore.getState().loadEmoteState(false);

        if (firstConvId) {
          void get().loadConversationMessages(firstConvId, Boolean(previousEntry));
        }
      } catch (err) {
        if (revision !== bootstrapRevision) return;
        if (err instanceof ApiClientError) {
          if (err.code === "workspace.disabled") {
            endWorkspaceSession("disabled", "共享空间暂未开启，仍可使用私密直连。");
            return;
          }
          if (err.code === "auth.required" || err.status === 401 || err.status === 403) {
            endWorkspaceSession("ready");
            return;
          }
        }
        if (!get().isPreviewMode && get().authStatus === "authenticated") {
          set({ connectionStatus: "offline" });
          return;
        }
        const health = await apiV1.getHealth().catch(() => null);
        if (revision !== bootstrapRevision) return;
        if (health && health.workspace?.enabled !== true) {
          endWorkspaceSession("disabled", "共享空间暂未开启，仍可使用私密直连。");
        } else {
          endWorkspaceSession("unreachable", "暂时无法连接共享空间，请检查网络后重试。");
        }
      } finally {
        finishSnapshot?.();
      }
    },

    acceptInviteAndBootstrap: async (inviteCode, profile) => {
      const revision = ++bootstrapRevision;
      await apiV1.acceptInvite(inviteCode, profile);
      if (revision === bootstrapRevision) await get().bootstrapWorkspace();
    },

    invalidateWorkspaceSession: (offline, accountChanged = false) => {
      if (get().isPreviewMode || !get().currentUser) return;
      ++bootstrapRevision;
      if (accountChanged && !offline) get().leaveP2PRoom();
      // Leave the new tab's remembered selection intact.
      set({
        ...resetWorkspaceSession(),
        authStatus: "unauthenticated",
        workspaceAvailability: "ready",
        workspaceStatusMessage: offline
          ? "浏览器登录状态已变化，暂时无法确认账号。请联网后重试。"
          : "共享空间登录状态已变化，请重新确认账号。",
      });
    },

    logout: async () => {
      ++bootstrapRevision;
      const actor = get().isPreviewMode ? undefined : get().currentUser?.id;
      get().leaveP2PRoom();
      if (typeof window !== "undefined" && window.location?.pathname?.startsWith("/workspace")) {
        window.history?.replaceState?.(null, "", "/");
      }
      endWorkspaceSession("ready");
      if (!actor) return;
      signOutTarget = actor;
      await confirmLogout(actor, false);
    },

    retryLogout: async () => {
      if (get().logoutWarning !== "unconfirmed" || !signOutTarget || get().currentUser) return;
      await confirmLogout(signOutTarget, true);
    },

    dismissLogoutWarning: () => {
      signOutTarget = undefined;
      set({ logoutWarning: null });
    },

    loadConversationMessages: async (conversationId, keepPosition = false) => {
      const initial = get();
      if (initial.isPreviewMode) return;
      const revision = initial.conversationEntry?.revision;
      const baseline = initial.messagesByConv[conversationId] || [];
      const request = {};
      historyRequests.set(conversationId, request);
      let history: "ready" | "failed" = "failed";
      try {
        const res = await apiV1.listMessages(conversationId);
        const snap = get();
        if (historyRequests.get(conversationId) !== request || snap.currentUser?.id !== initial.currentUser?.id ||
          !snap.conversations[conversationId] || !Array.isArray(res.messages)) return;
        const { messages: mapped, members: nextMembers } = mapHistory(snap, conversationId, res.messages);
        const local = snap.messagesByConv[conversationId] || [];
        const reconciled = mergeWorkspaceMessageWindow(local, mapped, {
          baselineMessages: baseline,
          requestRevision: 0,
          currentRevision: local === baseline ? 0 : 1,
          authoritativeWindow: true,
          preservePostRequestMessages: true,
        });
        const newestEdits = new Map<string, V1Message>();
        for (const rows of [local, mapped]) {
          for (const row of rows) {
            if (row.editedAt || row.editedLocally) newestEdits.set(row.id, withNewerEdit(row, newestEdits.get(row.id)));
          }
        }
        const latest = newestEdits.size ? reconciled.map((row) => withNewerEdit(row, newestEdits.get(row.id))) : reconciled;
        const keep = (keepPosition && snap.activeConversationId === conversationId) ||
          (snap.historyTarget?.conversationId === conversationId && snap.historyTarget.state !== "failed");
        const { messages: window, gaps } = reconcileLatest(
          local, snap.historyGapsByConv[conversationId] || [], withPendingRows(local, latest), keep,
        );
        const unreadIds = new Set(window.filter((message) => unreadMessage(message, snap.currentUser?.id)).map((m) => m.id));
        history = "ready";
        set((s) => ({
          members: nextMembers,
          conversations: {
            ...s.conversations, [conversationId]: summaryFromLatestEdit(s.conversations[conversationId], window),
          },
          historyGapsByConv: { ...s.historyGapsByConv, [conversationId]: gaps },
          messagesByConv: {
            ...s.messagesByConv,
            [conversationId]: window,
          },
          hasMoreBeforeByConv: {
            ...s.hasMoreBeforeByConv,
            [conversationId]: mapped.length >= 80,
          },
          liveIncomingIdsByConv: {
            ...s.liveIncomingIdsByConv,
            [conversationId]: (s.liveIncomingIdsByConv[conversationId] || []).filter((id) => unreadIds.has(id)),
          },
        }));
      } catch {
        // Keep existing cached messages
      } finally {
        if (historyRequests.get(conversationId) === request) {
          historyRequests.delete(conversationId);
          set((s) => s.currentUser?.id === initial.currentUser?.id && s.conversationEntry?.conversationId === conversationId &&
            s.conversationEntry.revision === revision ? { conversationEntry: { ...s.conversationEntry, history } } : {});
        }
      }
    },

    loadOlderMessages: async (conversationId) => {
      const initial = get();
      const existing = initial.messagesByConv[conversationId] || [];
      const oldest = existing.find((m) => m.status !== "sending" && m.status !== "failed");
      if (!oldest || initial.isPreviewMode || initial.loadingOlderByConv[conversationId] ||
        initial.hasMoreBeforeByConv[conversationId] === false) return 0;
      set({ loadingOlderByConv: { ...initial.loadingOlderByConv, [conversationId]: true } });
      try {
        const res = await apiV1.listMessages(conversationId, { before: oldest.id, limit: 60 });
        const snap = get();
        const current = snap.messagesByConv[conversationId] || [];
        if (snap.sessionEpoch !== initial.sessionEpoch || !snap.conversations[conversationId] ||
          !Array.isArray(res.messages) || current.find((m) => m.status !== "sending" && m.status !== "failed")?.id !== oldest.id) return 0;
        const page = mapHistory(snap, conversationId, res.messages);
        const ids = new Set(current.map((m) => m.id));
        const older = page.messages.filter((m) => !ids.has(m.id));
        set({
          members: page.members,
          messagesByConv: { ...snap.messagesByConv, [conversationId]: [...older, ...current] },
          hasMoreBeforeByConv: { ...snap.hasMoreBeforeByConv, [conversationId]: page.messages.length >= 60 },
        });
        return older.length;
      } catch {
        return 0;
      } finally {
        if (initial.sessionEpoch === get().sessionEpoch) {
          set((s) => ({ loadingOlderByConv: { ...s.loadingOlderByConv, [conversationId]: false } }));
        }
      }
    },

    loadHistoryGap: (conversationId, after) => readHistoryWindow(conversationId, { after }),

    markVisibleConversationRead: async (conversationId, messageId, retry = true) => {
      const initial = get();
      const conversation = initial.conversations[conversationId];
      if (!initial.currentUser || initial.activeConversationId !== conversationId || !conversation ||
        initial.conversationEntry?.conversationId !== conversationId || initial.conversationEntry.history !== "ready" ||
        initial.connectionStatus !== "connected") return;
      const message = initial.messagesByConv[conversationId]?.find((item) => item.id === messageId);
      if (!message || !isReadAnchor(message)) return;
      const alreadyAtOrBeyond =
        message.creationSeq !== undefined && conversation.lastReadSeq !== undefined
          ? message.creationSeq <= conversation.lastReadSeq && conversation.unreadCount === 0
          : conversation.lastReadMessageId === messageId && conversation.unreadCount === 0;
      if (alreadyAtOrBeyond) return;

      const existingReq = readRequests.get(conversationId);
      if (existingReq?.retryTimer) {
        clearTimeout(existingReq.retryTimer);
        readRequests.delete(conversationId);
      } else if (existingReq) {
        existingReq.queuedMessageId = messageId;
        return;
      }

      const token = {};
      const entry: { token: object; queuedMessageId?: string; retryTimer?: ReturnType<typeof setTimeout> } = { token };
      readRequests.set(conversationId, entry);
      let succeeded = false;
      try {
        const receipt: Record<string, unknown> = initial.isPreviewMode
          ? { lastReadMessageId: messageId, unreadCount: 0, mentionCount: 0 }
          : await apiV1.markConversationRead(conversationId, messageId);
        succeeded = true;
        if (get().currentUser?.id === initial.currentUser.id && readRequests.get(conversationId)?.token === token) {
          applyReadProjection(
            conversationId,
            receipt.lastReadMessageId !== undefined ? receipt : { lastReadMessageId: messageId, ...receipt },
            initial,
          );
        }
      } catch {
        // A retry may only advance to a row that was actually seen during this visit.
        if (retry && readRequests.get(conversationId)?.token === token) {
          entry.retryTimer = setTimeout(() => {
            if (readRequests.get(conversationId)?.token !== token) return;
            readRequests.delete(conversationId);
            const snap = get();
            if (snap.sessionEpoch === initial.sessionEpoch &&
              snap.conversationEntry?.revision === initial.conversationEntry?.revision &&
              snap.activeConversationId === conversationId && !snap.highlightedMessageId &&
              (snap.conversations[conversationId]?.unreadCount ?? 0) > 0 &&
              snap.connectionStatus === "connected") {
              void snap.markVisibleConversationRead(conversationId, entry.queuedMessageId || messageId, false);
            }
          }, 1800);
        }
      } finally {
        const current = readRequests.get(conversationId);
        if (current?.token === token && !current.retryTimer) {
          const queued = current.queuedMessageId;
          readRequests.delete(conversationId);
          if (succeeded && queued && queued !== messageId) {
            void get().markVisibleConversationRead(conversationId, queued);
          }
        }
      }
    },

    selectConversation: (conversationId) => {
      if (get().activeConversationId !== conversationId) useLaneStore.getState().closeInspector();
      set((s) => ({
        activeConversationId: conversationId,
        conversationEntry: {
          ...readConversationUnread(undefined, s.conversations[conversationId]),
          conversationId,
          revision: (s.conversationEntry?.revision || 0) + 1,
          history: s.isPreviewMode ? "ready" : "loading",
          incomingAtEntry: s.liveIncomingIdsByConv[conversationId] || [],
          lastMessageAt: s.conversations[conversationId]?.lastMessageAt,
        },
        highlightedMessageId: null,
        historyTarget: null,
      }));
      rememberConversation(get());
      if (!get().isPreviewMode) {
        void get().loadConversationMessages(conversationId);
      }
    },

    jumpToMessage: (conversationId, messageId) => {
      const state = get();
      if (!state.conversations[conversationId] || !messageId) return;
      if (state.activeConversationId !== conversationId) state.selectConversation(conversationId);
      const local = get().messagesByConv[conversationId]?.find((m) => m.id === messageId);
      const target: HistoryTarget = {
        conversationId,
        messageId,
        state: local?.hiddenByCurrentUser ? "failed" : local ? "located" : "loading",
      };
      set({ historyTarget: target, highlightedMessageId: target.state === "failed" ? null : messageId });
      if (target.state !== "loading") return;
      void readHistoryWindow(conversationId, { target }).then((found) => {
        if (!found && get().historyTarget === target) {
          set({ historyTarget: { ...target, state: "failed" }, highlightedMessageId: null });
        }
      });
    },

    clearHighlightedMessage: () => set({ highlightedMessageId: null }),
    dismissHistoryTarget: () => set({ historyTarget: null, highlightedMessageId: null }),

    setDraft: (conversationId, value, replyToMessageId) => {
      const { currentUser, isPreviewMode, conversations } = get();
      if (!currentUser || !conversations[conversationId]) return;
      const draft: DraftEntry = typeof value === "string" ? { text: value, replyToMessageId } : value;
      set((s) => {
        const next = { ...s.drafts };
        if (!draft.text && !draft.replyToMessageId) {
          delete next[conversationId];
        } else {
          next[conversationId] = draft;
        }
        return { drafts: next };
      });
      if (!isPreviewMode) void saveWorkspaceDraft(
        currentUser.id, conversationId, draft.text, draft.replyToMessageId, draft.mentions, draft.explicitMentionsOnly
      );
    },

    setScrollTop: (conversationId, scrollTop) => {
      const { currentUser, isPreviewMode, conversations } = get();
      if (!currentUser || !conversations[conversationId]) return;
      set((s) => ({
        scrollTops: { ...s.scrollTops, [conversationId]: scrollTop },
      }));
      if (!isPreviewMode) void saveWorkspaceScroll(currentUser.id, conversationId, scrollTop);
    },

    sendWorkspaceMessage: async (conversationId, text, replyToId, attachments, mentions, explicitMentionsOnly) => {
      const state = get();
      const trimmed = text.trim();
      if (!trimmed && !attachments?.length) return;
      if (unsafeMemberBroadcast({ text, mentions }, state.conversations[conversationId], state.currentUser?.id)) {
        useEmoteStore.getState().showToast(BROADCAST_WARNING);
        return;
      }
      const leading = text.length - text.trimStart().length;
      const blocks = buildTextAndMentionBlocks(
        trimmed, state.conversations[conversationId], state.members, state.currentUser?.id,
        mentions?.map((item) => ({ ...item, start: item.start - leading })), explicitMentionsOnly
      );
      await queueWorkspaceMessage(
        conversationId, trimmed || "[文件]", blocks, replyToId, attachments?.length ? attachments : undefined
      );
    },

    sendCustomSticker: async (conversationId, customEmoteId, replyToId) => {
      const id = customEmoteId.trim();
      if (!id) return;
      const shortcode = id.startsWith("custom:") ? id : `custom:${id}`;
      await queueWorkspaceMessage(conversationId, "[表情]", [{ type: "emoji", shortcode }], replyToId);
    },

    sendStickerPackShare: async (conversationId, share) => {
      if (!share?.id) return false;
      return queueWorkspaceMessage(conversationId, `[表情包] ${share.name}`, [
        { type: "emote_collection", shareId: share.id, share },
      ]);
    },

    retryWorkspaceMessage: async (conversationId, messageId) => {
      const state = get();
      const list = state.messagesByConv[conversationId] || [];
      const message = list.find((m) => m.id === messageId);
      if (!state.conversations[conversationId] || state.isPreviewMode ||
          message?.status !== "failed" || message.senderId !== state.currentUser?.id ||
          !message.clientMessageId || message.id !== `opt_${message.clientMessageId}`) return;
      set({
        messagesByConv: {
          ...state.messagesByConv,
          [conversationId]: list.map((m) => m.id === messageId ? { ...m, status: "sending" } : m),
        },
      });
      await deliverWorkspaceMessage(message);
    },

    reviewWorkspaceEdit: async (opened) => {
      const { conversationId, id } = opened;
      const state = get();
      if (!state.currentUser || state.currentUser.id !== opened.senderId || !state.conversations[conversationId]) return;
      const currentRevision = () => {
        const current = get().messagesByConv[conversationId]?.find((item) => item.id === id);
        return current && !current.recalledAt && !current.hiddenByCurrentUser &&
          compareEditRevision(current.editedAt, opened.editedAt) > 0 ? current : undefined;
      };
      const projected = currentRevision();
      if (projected || state.isPreviewMode) return projected;
      // A 409 can arrive before the socket catches up. Fetch just the source
      // being reviewed without moving the timeline or marking other rows read.
      try {
        const page = await apiV1.listMessages(conversationId, { around: id, limit: 10 });
        const latest = get();
        if (latest.sessionEpoch !== state.sessionEpoch || !latest.conversations[conversationId]) return;
        const message = page.messages?.find((row) => row.id === id);
        if (message && (!message.conversationId || message.conversationId === conversationId)) {
          latest.applyRealtimeEvent({ type: "message.edited", conversationId, payload: { message } });
        }
        return currentRevision();
      } catch {
        return;
      }
    },

    editWorkspaceMessage: async (conversationId, messageId, newText, context) => {
      const state = get();
      const target = state.messagesByConv[conversationId]?.find((m) => m.id === messageId);
      if (!newText.trim() || !target || target.recalledAt || target.hiddenByCurrentUser ||
          target.senderId !== state.currentUser?.id || !canEditMessageBody(target) ||
          target.status === "sending" || target.status === "failed") return false;
      const fail = (message: string) => {
        if (get().sessionEpoch === state.sessionEpoch) {
          (context?.onError ?? useEmoteStore.getState().showToast)(message);
        }
        return false;
      };
      const opened = context?.target ?? target;
      if (opened.id !== messageId || opened.conversationId !== conversationId ||
          compareEditRevision(opened.editedAt, target.editedAt) !== 0) {
        return fail(MESSAGE_EDIT_CONFLICT);
      }
      const edit = prepareMessageEdit(target, { text: newText, mentions: context?.mentions });
      if ("error" in edit) return fail(edit.error);
      const { plainText, blocks } = edit;
      let editedAt: string | undefined;
      let preview = plainText;
      try {
        if (!state.isPreviewMode) {
          const response = await apiV1.editMessage(messageId, plainText, {
            expectedEditedAt: opened.editedAt || "", ...(blocks && { blocks }),
          });
          if (!response.ok) return fail("编辑未保存。内容已保留，请重试。");
          editedAt = response.editedAt;
          preview = response.plainText ?? plainText;
        }
      } catch (err) {
        if (err instanceof ApiClientError && err.code === "v1.message_changed") return fail(MESSAGE_EDIT_CONFLICT);
        return fail("编辑未保存。内容已保留，请重试。");
      }
      const latest = get();
      if (latest.sessionEpoch !== state.sessionEpoch || !latest.conversations[conversationId]) return false;
      const list = latest.messagesByConv[conversationId] || [];
      const current = list.find((m) => m.id === messageId);
      if (!current || current.recalledAt || current.hiddenByCurrentUser) return false;
      const moved = compareEditRevision(current.editedAt, target.editedAt) !== 0;
      if (editedAt) {
        const order = compareEditRevision(editedAt, current.editedAt);
        if (order < 0) return fail(MESSAGE_EDIT_CONFLICT);
        if (!order && moved) {
          if (current.blocks?.length) return true;
          // Same revision, but the socket only supplied the bounded preview.
          preview = current.plainText || preview;
          editedAt = current.editedAt;
        }
      } else if (moved) {
        // A socket projection can beat PATCH. Legacy responses have no
        // revision, so compare the source with recipient IDs, never previews.
        const projected = prepareMessageEdit(current, messageDraft(current));
        const same = "plainText" in projected && projected.plainText === plainText &&
          JSON.stringify(projected.blocks ?? [{ type: "text", text: plainText }]) ===
          JSON.stringify(blocks ?? [{ type: "text", text: plainText }]);
        return same || fail(MESSAGE_EDIT_CONFLICT);
      }
      const edited: V1Message = {
        ...current,
        plainText: preview,
        blocks: blocks ?? [{ type: "text", text: plainText }],
        editedAt: editedAt || current.editedAt,
        editedLocally: !editedAt,
      };
      set({
        messagesByConv: {
          ...latest.messagesByConv,
          [conversationId]: list.map((m) => m.id === messageId ? edited : m),
        },
        ...(isSummaryMessage(latest.conversations[conversationId], list, messageId) ? {
          conversations: {
            ...latest.conversations,
            [conversationId]: {
              ...latest.conversations[conversationId],
              lastMessageText: formatConversationPreviewText(preview),
            },
          },
        } : {}),
      });
      return true;
    },

    recallWorkspaceMessage: async (conversationId, messageId) => {
      const { sessionEpoch } = get();
      const prevMessages = get().messagesByConv[conversationId] || [];
      const prevTarget = prevMessages.find((m) => m.id === messageId);
      if (!prevTarget || prevTarget.recalledAt || prevTarget.status === "sending" || prevTarget.status === "failed") return;
      if (!get().isPreviewMode) {
        try {
          await apiV1.recallMessage(messageId);
        } catch (err) {
          if (get().sessionEpoch === sessionEpoch) {
            useEmoteStore.getState().showToast(err instanceof Error ? err.message : "撤回消息失败，请稍后重试");
          }
          return;
        }
        if (get().sessionEpoch !== sessionEpoch || !get().conversations[conversationId]) return;
      }
      const isOwn = Boolean(
        get().currentUser?.id && prevTarget.senderId === get().currentUser?.id
      );
      const source = isOwn && canEditMessageBody(prevTarget) ? recalledMessageDraft(prevTarget) : undefined;
      const savedDraft: RecalledDraftEntry | undefined = source?.text
        ? { text: source.text, replyToId: source.replyToMessageId, mentions: source.mentions } : undefined;
      applyMessageRecall(messageId, conversationId, new Date().toISOString(), { authorId: prevTarget.senderId });
      if (savedDraft) set((s) => ({
        recalledDrafts: { ...s.recalledDrafts, [messageId]: savedDraft },
      }));
    },

    toggleReaction: async (conversationId, messageId, emoji) => {
      const { sessionEpoch } = get();
      const normalizedKey = normalizeReactionEmoteKey(emoji);
      if (!normalizedKey) return;
      const myUserId = get().currentUser?.id;
      const prevMessages = get().messagesByConv[conversationId] || [];
      const targetMsg = prevMessages.find((m) => m.id === messageId);
      const prevReactions = targetMsg ? { ...targetMsg.reactions } : null;

      set((s) => ({
        messagesByConv: {
          ...s.messagesByConv,
          [conversationId]: (s.messagesByConv[conversationId] || []).map((m) => {
            if (m.id !== messageId) return m;
            const prev = m.reactions[normalizedKey] || { count: 0, reactedByMe: false, users: [] };
            const nextReacted = !prev.reactedByMe;
            const nextCount = Math.max(0, prev.count + (nextReacted ? 1 : -1));
            const prevUsers = Array.isArray(prev.users) ? prev.users : [];
            const nextUsers = myUserId
              ? nextReacted
                ? prevUsers.includes(myUserId)
                  ? prevUsers
                  : [...prevUsers, myUserId]
                : prevUsers.filter((id) => id !== myUserId)
              : prevUsers;
            const nextReactions = { ...m.reactions };
            if (nextCount === 0) {
              delete nextReactions[normalizedKey];
            } else {
              nextReactions[normalizedKey] = {
                count: nextCount,
                reactedByMe: nextReacted,
                ...(nextUsers.length > 0 ? { users: nextUsers } : {}),
              };
            }
            return { ...m, reactions: nextReactions };
          }),
        },
      }));
      if (!get().isPreviewMode) {
        try {
          await apiV1.reactToMessage(messageId, normalizedKey);
        } catch {
          if (get().sessionEpoch !== sessionEpoch) return;
          if (prevReactions) {
            set((s) => ({
              messagesByConv: {
                ...s.messagesByConv,
                [conversationId]: (s.messagesByConv[conversationId] || []).map((m) =>
                  m.id === messageId ? { ...m, reactions: prevReactions } : m
                ),
              },
            }));
          }
        }
      }
    },

    togglePinMessage: pinWrites.togglePinMessage,
    togglePinConversation: pinWrites.togglePinConversation,
    updateUserPreferences: pinWrites.updateUserPreferences,

    createGroup: async (title, memberIds, avatar) => {
      const { sessionEpoch } = get();
      const trimmedTitle = title.trim();
      const peers = Array.from(new Set(memberIds.filter(Boolean)));
      if (!trimmedTitle || peers.length === 0) return null;

      if (get().isPreviewMode) {
        const newId = `conv_grp_${crypto.randomUUID().slice(0, 8)}`;
        const meId = get().currentUser?.id || "usr_owner_1";
        const allMembers = Array.from(new Set([meId, ...peers]));
        const avatarSplit = avatar
          ? splitConversationAvatar("group", { avatarEmoji: avatar }, get().members, allMembers, meId)
          : {};
        set((s) => ({
          conversations: {
            ...s.conversations,
            [newId]: {
              id: newId,
              kind: "group",
              title: trimmedTitle,
              avatarUrl: avatarSplit.avatarUrl,
              avatarEmoji: avatarSplit.avatarEmoji,
              unreadCount: 0,
              mentionCount: 0,
              pinnedMessageIds: [],
              memberIds: allMembers,
              lastMessageText: `${s.currentUser?.displayName || "我"} 创建了群聊「${trimmedTitle}」`,
              lastMessageAt: new Date().toISOString(),
            },
          },
          conversationOrder: [newId, ...s.conversationOrder],
          messagesByConv: {
            ...s.messagesByConv,
            [newId]: [],
          },
          activeConversationId: newId,
        }));
        return newId;
      }

      const res = await apiV1.createGroupConversation(trimmedTitle, peers, avatar);
      if (get().sessionEpoch !== sessionEpoch) return null;
      const convObj = (res.conversation || res) as Record<string, unknown>;
      const newId = String(convObj.id || "");
      if (!newId) {
        await get().bootstrapWorkspace();
        return null;
      }
      set((s) => {
        const nextMembers = { ...s.members };
        const parsedMemberIds = Array.isArray(convObj.members)
          ? (convObj.members as Array<Record<string, unknown>>)
              .map((m) => upsertRawMemberRecord(nextMembers, m))
              .filter(Boolean)
          : Array.isArray(convObj.memberIds)
          ? convObj.memberIds.map(String).filter(Boolean)
          : Array.from(new Set([s.currentUser?.id || "", ...peers])).filter(Boolean);
        const avatarSplit = splitConversationAvatar(
          "group",
          convObj,
          nextMembers,
          parsedMemberIds,
          s.currentUser?.id
        );
        const nextConv: V1Conversation = {
          id: newId,
          kind: "group",
          title: String(convObj.title || trimmedTitle),
          avatarUrl: avatarSplit.avatarUrl,
          avatarEmoji: avatarSplit.avatarEmoji,
          unreadCount: 0,
          mentionCount: 0,
          pinnedMessageIds: [],
          memberIds: parsedMemberIds,
          lastMessageAt: String(convObj.createdAt || new Date().toISOString()),
        };
        const exists = s.conversationOrder.includes(newId);
        return {
          members: nextMembers,
          conversations: { ...s.conversations, [newId]: nextConv },
          conversationOrder: exists ? s.conversationOrder : [newId, ...s.conversationOrder],
          activeConversationId: newId,
        };
      });
      void get().loadConversationMessages(newId);
      return newId;
    },

    updateGroupProfile: async (conversationId, patch) => {
      const state = get();
      const prevConv = state.conversations[conversationId];
      if (!prevConv || prevConv.kind !== "group") return;

      const optimisticTitle =
        patch.title !== undefined ? patch.title.trim() || prevConv.title : prevConv.title;
      const optimisticAvatar =
        patch.avatar !== undefined
          ? patch.avatar
            ? splitConversationAvatar(
                "group",
                { avatarEmoji: patch.avatar },
                state.members,
                prevConv.memberIds,
                state.currentUser?.id
              )
            : { avatarUrl: undefined, avatarEmoji: undefined }
          : { avatarUrl: prevConv.avatarUrl, avatarEmoji: prevConv.avatarEmoji };

      set((s) => ({
        conversations: {
          ...s.conversations,
          [conversationId]: {
            ...prevConv,
            title: optimisticTitle,
            avatarUrl: optimisticAvatar.avatarUrl,
            avatarEmoji: optimisticAvatar.avatarEmoji,
          },
        },
      }));

      if (state.isPreviewMode) return;

      const res = await apiV1.updateGroupConversation(conversationId, patch);
      if (get().sessionEpoch !== state.sessionEpoch || !get().conversations[conversationId]) return;
      const convObj = res.conversation;
      if (convObj && typeof convObj === "object") {
        set((s) => {
          const current = s.conversations[conversationId] || prevConv;
          const nextMembers = { ...s.members };
          const parsedMemberIds = Array.isArray(convObj.members)
            ? (convObj.members as Array<Record<string, unknown>>)
                .map((m) => upsertRawMemberRecord(nextMembers, m))
                .filter(Boolean)
            : current.memberIds;
          const serverAvatar = splitConversationAvatar(
            "group",
            convObj,
            nextMembers,
            parsedMemberIds,
            s.currentUser?.id
          );
          return {
            members: nextMembers,
            conversations: {
              ...s.conversations,
              [conversationId]: {
                ...current,
                title: String(convObj.title || optimisticTitle),
                avatarUrl: serverAvatar.avatarUrl,
                avatarEmoji: serverAvatar.avatarEmoji,
                memberIds: parsedMemberIds,
              },
            },
          };
        });
      }
      void get().loadConversationMessages(conversationId);
    },

    uploadGroupAvatar: async (conversationId, file) => {
      const { sessionEpoch } = get();
      if (get().isPreviewMode) {
        const blobUrl = URL.createObjectURL(file);
        await get().updateGroupProfile(conversationId, { avatar: blobUrl });
        return;
      }
      const uploaded = await apiV1.uploadWorkspaceFile(conversationId, file, groupAvatarSession.signal);
      if (get().sessionEpoch !== sessionEpoch || !get().conversations[conversationId]) return;
      if (typeof uploaded.usedToday === "number") {
        set({ quotaUsedBytes: uploaded.usedToday });
      }
      await get().updateGroupProfile(conversationId, { avatar: uploaded.previewUrl });
    },

    inviteGroupMembers: async (conversationId, userIds) => {
      const cleaned = Array.from(new Set(userIds.filter(Boolean)));
      if (cleaned.length === 0) return;
      const state = get();
      const prevConv = state.conversations[conversationId];
      if (!prevConv || prevConv.kind !== "group") return;

      const mergedIds = Array.from(new Set([...prevConv.memberIds, ...cleaned]));
      set((s) => ({
        conversations: {
          ...s.conversations,
          [conversationId]: {
            ...prevConv,
            memberIds: mergedIds,
          },
        },
      }));

      if (state.isPreviewMode) return;

      const res = await apiV1.addGroupMembers(conversationId, cleaned);
      if (get().sessionEpoch !== state.sessionEpoch || !get().conversations[conversationId]) return;
      const convObj = res.conversation;
      if (convObj && typeof convObj === "object") {
        set((s) => {
          const current = s.conversations[conversationId] || prevConv;
          const nextMembers = { ...s.members };
          const parsedMemberIds = Array.isArray(convObj.members)
            ? (convObj.members as Array<Record<string, unknown>>)
                .map((m) => upsertRawMemberRecord(nextMembers, m))
                .filter(Boolean)
            : mergedIds;
          return {
            members: nextMembers,
            conversations: {
              ...s.conversations,
              [conversationId]: {
                ...current,
                memberIds: parsedMemberIds,
              },
            },
          };
        });
      }
      void get().loadConversationMessages(conversationId);
    },

    removeGroupMember: async (conversationId, userId) => {
      if (!userId) return;
      const state = get();
      const prevConv = state.conversations[conversationId];
      if (!prevConv || prevConv.kind !== "group") return;

      set((s) => ({
        conversations: {
          ...s.conversations,
          [conversationId]: {
            ...prevConv,
            memberIds: prevConv.memberIds.filter((id) => id !== userId),
          },
        },
      }));

      if (state.isPreviewMode) return;

      try {
        await apiV1.removeGroupMember(conversationId, userId);
        if (get().sessionEpoch === state.sessionEpoch) void get().loadConversationMessages(conversationId);
      } catch (err) {
        if (get().sessionEpoch !== state.sessionEpoch || !get().conversations[conversationId]) return;
        set((s) => ({
          conversations: {
            ...s.conversations,
            [conversationId]: prevConv,
          },
        }));
        throw err;
      }
    },

    leaveGroup: async (conversationId) => {
      const state = get();
      const prevConv = state.conversations[conversationId];
      if (!prevConv || prevConv.kind !== "group") return;

      if (!state.isPreviewMode) {
        await apiV1.leaveGroupConversation(conversationId);
        if (get().sessionEpoch !== state.sessionEpoch || !get().conversations[conversationId]) return;
      }

      removeConversation(conversationId);
    },

    forwardMessage: async (messageIds, targetConversationId) => {
      if (get().isPreviewMode) return;
      await apiV1.forwardMessages(messageIds, targetConversationId);
    },

    loadThread: async (rootMessageId, signal, conversationId) => {
      const initial = get();
      if (initial.isPreviewMode) return;
      if (initial.recalledMessageIds.has(rootMessageId)) return;
      const baseline = initial.threadsByRootId[rootMessageId]?.replies || [];
      const view = await apiV1.getThread(rootMessageId, signal);
      const state = get();
      if (signal?.aborted || state.sessionEpoch !== initial.sessionEpoch || state.recalledMessageIds.has(rootMessageId)) return;
      if (view.rootMessageId !== rootMessageId || !Array.isArray(view.replies) ||
        (conversationId && !state.conversations[conversationId]) ||
        view.replies.some((r) => r.threadRootId !== rootMessageId || !state.conversations[r.conversationId] ||
          (conversationId && r.conversationId !== conversationId))) {
        throw new Error("话题已不可用");
      }
      // A send can finish between reading the thread and receiving its response.
      const seen = new Set([...baseline, ...view.replies].map((r) => r.id));
      const pending = state.threadsByRootId[rootMessageId]?.replies.filter((r) => !seen.has(r.id)) || [];
      const received = pending.length ? [...view.replies, ...pending] : view.replies;
      const replies = received.filter((reply) => !state.recalledMessageIds.has(reply.id));
      set({ threadsByRootId: {
        ...state.threadsByRootId,
        [rootMessageId]: { ...view, replyCount: replies.length, replies },
      } });
    },

    sendThreadReply: async (rootMessageId, text, alsoSendToChannel) => {
      const initial = get();
      if (initial.recalledMessageIds.has(rootMessageId)) throw new Error("话题已不可用");
      const reply = initial.isPreviewMode ? {
        id: "tr_" + crypto.randomUUID().slice(0, 8),
        conversationId: initial.activeConversationId || "",
        threadRootId: rootMessageId,
        alsoSendToChannel,
        authorId: initial.currentUser?.id || "",
        authorName: initial.currentUser?.displayName || "我",
        plainText: text.trim(),
        createdAt: new Date().toISOString(),
      } : await apiV1.replyThread(rootMessageId, text.trim(), alsoSendToChannel);
      const state = get();
      if (state.sessionEpoch !== initial.sessionEpoch) return;
      if (sourceRecalled(state.recalledMessageIds, reply.id, rootMessageId)) return;
      if (!reply.id || reply.threadRootId !== rootMessageId || !state.conversations[reply.conversationId]) {
        throw new Error("话题已不可用");
      }
      const existing = state.threadsByRootId[rootMessageId];
      if (existing?.replies.some((item) => item.id === reply.id)) return;
      const replies = [...(existing?.replies || []), reply];
      const list = state.messagesByConv[reply.conversationId];
      const messages = list?.map((message) => {
        if (message.id !== rootMessageId || message.threadPreviewReplies?.some((item) => item.id === reply.id)) return message;
        return {
          ...message,
          threadReplyCount: Math.max((message.threadReplyCount || 0) + 1, replies.length),
          threadLastRepliedAt: reply.createdAt,
          threadPreviewReplies: [...(message.threadPreviewReplies || []), {
            id: reply.id, authorId: reply.authorId,
            authorName: state.members[reply.authorId]?.displayName || reply.authorName || "我",
            plainText: reply.plainText, createdAt: reply.createdAt,
          }].slice(-3),
        };
      });
      set({
        messagesByConv: messages ? { ...state.messagesByConv, [reply.conversationId]: messages } : state.messagesByConv,
        threadsByRootId: {
          ...state.threadsByRootId,
          [rootMessageId]: { ...existing, rootMessageId, replyCount: replies.length, replies },
        },
      });
    },

    triggerCardAction: async (cardId, actionId, payload) => {
      if (get().isPreviewMode) return;
      await apiV1.invokeCardAction(cardId, actionId, payload);
    },

    createP2PRoom: async () => {
      const epoch = resetPrivateRoom();
      privateRoomAccount = get().currentUser?.id;
      scrubP2PRoomFromUrl("/direct");
      const keyStr = await generateRoomKeyString();
      const { key, fingerprint } = await deriveAesKey(keyStr);
      if (get().p2pSessionEpoch !== epoch) return "";

      if (get().isPreviewMode) {
        const previewId = crypto.randomUUID().slice(0, 12);
        const shareUrl = buildP2PShareUrl(previewId, keyStr);
        set({
          p2pAesKey: key,
          p2pRoom: {
            roomId: previewId,
            keyFingerprint: fingerprint,
            connectedPeers: 1,
            remotePeerCount: 0,
            status: "waiting_peer",
            shareUrl,
          },
          p2pMessages: [],
        });
        return shareUrl;
      }

      try {
        const created = await createRemoteP2PRoom();
        if (get().p2pSessionEpoch !== epoch) return "";
        // AppV1 projects the invite into the URL only while its chat is visible.
        const shareUrl = buildP2PShareUrl(created.roomId, keyStr);
        privateRoomAccount = get().currentUser?.id ?? privateRoomAccount;
        set({
          p2pAesKey: key,
          p2pRoom: {
            roomId: created.roomId,
            keyFingerprint: fingerprint,
            connectedPeers: 1,
            remotePeerCount: 0,
            status: "connecting",
            shareUrl,
            expiresAt: created.expiresAt,
          },
          p2pMessages: [],
        });
        wireP2PSession(created.roomId, key);
        return shareUrl;
      } catch (err) {
        if (get().p2pSessionEpoch !== epoch) return "";
        const errorMessage =
          err instanceof Error
            ? err.message
            : "无法连接 Go P2P 信令服务，请运行 pnpm dev 启动完整服务";
        set({
          p2pAesKey: null,
          p2pRoom: {
            roomId: "未连接",
            keyFingerprint: fingerprint,
            connectedPeers: 0,
            remotePeerCount: 0,
            status: "error",
            shareUrl: "",
            errorMessage,
          },
          p2pMessages: [],
        });
        return "";
      }
    },

    joinP2PRoom: async (roomId, keyStr) => {
      cancelP2PInvite();
      const revision = inviteRevision;
      const { p2pAesKey: previousKey, p2pRoom } = get();
      const shareUrl = buildP2PShareUrl(roomId, keyStr);
      if (previousKey && p2pRoom?.shareUrl === shareUrl) return;
      const current = () => revision === inviteRevision && get().p2pAesKey === previousKey;

      let material: Awaited<ReturnType<typeof deriveAesKey>>;
      try {
        material = await deriveAesKey(keyStr);
      } catch (err) {
        if (!current() || previousKey) return;
        scrubP2PRoomFromUrl("/direct");
        set({
          p2pRoom: {
            roomId,
            keyFingerprint: "--",
            connectedPeers: 0,
            remotePeerCount: 0,
            status: "error",
            shareUrl: "",
            errorMessage: err instanceof InvalidRoomKey
              ? err.message : "房间加密密钥无效，请核对完整邀请链接",
          },
        });
        return;
      }
      if (!current()) return;
      const join = () => {
        // Confirmation belongs to this exact navigation and room instance.
        if (!current()) return;
        resetPrivateRoom();
        privateRoomAccount = get().currentUser?.id;
        set({
          p2pAesKey: material.key,
          p2pRoom: {
            roomId,
            keyFingerprint: material.fingerprint,
            connectedPeers: 1,
            remotePeerCount: 0,
            status: get().isPreviewMode ? "waiting_peer" : "connecting",
            shareUrl,
          },
        });
        if (!get().isPreviewMode) wireP2PSession(roomId, material.key);
      };
      if (previousKey) set({ pendingP2PInvite: join });
      else join();
    },

    leaveP2PRoom: () => {
      resetPrivateRoom();
      scrubP2PRoomFromUrl("/direct");
    },

    setP2PDraft: (p2pDraft) => set({ p2pDraft }),

    sendP2PMessage: async (text, replyToId) => {
      const key = get().p2pAesKey;
      const room = get().p2pRoom;
      const trimmed = text.trim();
      if (!key || !room || !trimmed) return;

      const id = `p2p_${crypto.randomUUID()}`;
      const transport = activeP2PTransport;
      const senderName = "直连访客";
      const createdAt = new Date().toISOString();
      const canSendImmediately =
        room.status === "peer_connected" &&
        room.remotePeerCount > 0 &&
        Boolean(transport?.isOpen());

      const msg: P2PChatMessage = {
        id,
        senderName,
        isOwn: true,
        text: trimmed,
        replyToId,
        createdAt,
        deliveryStatus: canSendImmediately ? "sending" : "queued",
        reactions: {},
      };
      set((s) => ({
        p2pMessages: [...s.p2pMessages, msg],
        p2pDraft: s.p2pDraft === text ? "" : s.p2pDraft,
      }));

      if (!canSendImmediately || !transport || get().p2pAesKey !== key) {
        return;
      }

      const ok = await transport.sendChat({
        id,
        author: senderName,
        body: trimmed,
        at: createdAt,
        replyToId,
      }).catch(() => false);
      if (get().p2pAesKey !== key) return;
      set((s) => ({
        p2pMessages: s.p2pMessages.map((m) =>
          m.id === id
            ? {
                ...m,
                deliveryStatus: ok
                  ? m.deliveryStatus === "delivered"
                    ? "delivered"
                    : "sent"
                  : "failed",
              }
            : m
        ),
      }));
    },

    sendP2PFile: async (file, caption) => {
      const key = get().p2pAesKey;
      if (!key || !get().p2pRoom) return;
      if (file.size > P2P_MAX_FILE_BYTES) {
        throw new Error("直连内存模式单文件上限为 8 MB，大文件请使用共享空间传输");
      }

      const bytes = new Uint8Array(await file.arrayBuffer());
      const room = get().p2pRoom;
      if (!room || get().p2pAesKey !== key) return;
      const mimeType = file.type || "application/octet-stream";
      const blobUrl = createSafeP2PBlobUrl(bytes, mimeType);
      const id = `p2pf_${crypto.randomUUID()}`;
      const transport = activeP2PTransport;
      const senderName = "直连访客";
      const createdAt = new Date().toISOString();
      const trimmedCaption = (caption || "").trim();

      const canSendImmediately =
        room.status === "peer_connected" &&
        room.remotePeerCount > 0 &&
        Boolean(transport?.isOpen());

      const msg: P2PChatMessage = {
        id,
        senderName,
        isOwn: true,
        text: trimmedCaption,
        createdAt,
        deliveryStatus: canSendImmediately ? "sending" : "queued",
        reactions: {},
        attachment: {
          fileName: file.name,
          mimeType,
          byteSize: file.size,
          blobUrl,
        },
      };

      if (!canSendImmediately || !transport) {
        queuedP2PFileBytes.set(id, {
          fileName: file.name,
          mimeType,
          bytes,
          caption: trimmedCaption || undefined,
        });
        set((s) => ({ p2pMessages: [...s.p2pMessages, msg] }));
        return;
      }

      set((s) => ({ p2pMessages: [...s.p2pMessages, msg] }));
      if (get().p2pAesKey !== key) return;
      const ok = await transport.sendFile({
        id,
        author: senderName,
        fileName: file.name,
        mimeType,
        bytes,
        caption: trimmedCaption || undefined,
        at: createdAt,
      }).catch(() => false);
      if (get().p2pAesKey !== key) return;

      set((s) => ({
        p2pMessages: s.p2pMessages.map((m) =>
          m.id === id
            ? {
                ...m,
                deliveryStatus: ok
                  ? m.deliveryStatus === "delivered"
                    ? "delivered"
                    : "sent"
                  : "failed",
              }
            : m
        ),
      }));
    },

    patchMemberLocal: (userId, patch) => {
      if (!userId) return;
      set((s) => {
        const existing = s.members[userId];
        const updated: V1User = existing
          ? { ...existing, ...patch }
          : {
              id: userId,
              displayName: patch.displayName || userId,
              role: patch.role || "bot",
              ...patch,
            };
        return {
          members: {
            ...s.members,
            [userId]: updated,
          },
        };
      });
    },

    updateMyProfile: async (patch) => {
      const { sessionEpoch } = get();
      const me = get().currentUser;
      if (!me) return;
      if (get().isPreviewMode) {
        const nextNickname =
          patch.nickname !== undefined
            ? patch.nickname.trim() || me.handle || me.displayName
            : me.nickname || me.displayName;
        const nextMe: V1User = {
          ...me,
          displayName: nextNickname,
          nickname: nextNickname,
          ...(typeof patch.searchDiscoverable === "boolean"
            ? { searchDiscoverable: patch.searchDiscoverable }
            : {}),
        };
        set((s) => ({
          currentUser: nextMe,
          members: { ...s.members, [me.id]: { ...s.members[me.id], ...nextMe } },
        }));
        return;
      }

      const res = await apiV1.updateMyProfile(patch);
      if (get().sessionEpoch !== sessionEpoch) return;
      const u = (res.user || {}) as Record<string, unknown>;
      set((s) => {
        const cur = s.currentUser;
        if (!cur) return s;
        const nextMembers = { ...s.members };
        upsertRawMemberRecord(nextMembers, { ...cur, ...u, id: cur.id });
        const resolved = nextMembers[cur.id];
        const nextMe: V1User = {
          ...cur,
          ...(resolved || {}),
          displayName:
            resolved?.displayName ||
            (patch.nickname !== undefined ? patch.nickname.trim() || cur.displayName : cur.displayName),
          nickname:
            typeof u.nickname === "string"
              ? u.nickname.trim() || undefined
              : patch.nickname !== undefined
              ? patch.nickname.trim() || undefined
              : cur.nickname,
          ...(typeof u.searchDiscoverable === "boolean"
            ? { searchDiscoverable: u.searchDiscoverable }
            : typeof patch.searchDiscoverable === "boolean"
            ? { searchDiscoverable: patch.searchDiscoverable }
            : {}),
        };
        nextMembers[cur.id] = { ...(nextMembers[cur.id] || nextMe), ...nextMe };
        return {
          currentUser: nextMe,
          members: nextMembers,
        };
      });
    },

    uploadMyAvatar: async (file) => {
      const { sessionEpoch } = get();
      const me = get().currentUser;
      if (!me) return;
      if (get().isPreviewMode) {
        const blobUrl = URL.createObjectURL(file);
        set((s) => {
          const cur = s.currentUser;
          if (!cur) return s;
          const nextMe = { ...cur, avatarUrl: blobUrl };
          return {
            currentUser: nextMe,
            members: { ...s.members, [cur.id]: { ...(s.members[cur.id] || nextMe), avatarUrl: blobUrl } },
          };
        });
        return;
      }

      const res = await apiV1.uploadMyAvatar(file);
      if (get().sessionEpoch !== sessionEpoch) return;
      const u = (res.user || {}) as Record<string, unknown>;
      const rawAvatar =
        typeof res.avatarUrl === "string" && res.avatarUrl.trim()
          ? res.avatarUrl.trim()
          : typeof u.avatarUrl === "string" && u.avatarUrl.trim()
          ? u.avatarUrl.trim()
          : `/api/workspace/avatars/${encodeURIComponent(me.id)}`;
      const cacheBusted = rawAvatar.includes("?")
        ? `${rawAvatar}&v=${Date.now()}`
        : `${rawAvatar}?v=${Date.now()}`;

      set((s) => {
        const cur = s.currentUser;
        if (!cur) return s;
        const nextMe: V1User = { ...cur, avatarUrl: cacheBusted };
        return {
          currentUser: nextMe,
          members: {
            ...s.members,
            [cur.id]: { ...(s.members[cur.id] || nextMe), avatarUrl: cacheBusted },
          },
        };
      });
    },

    deleteMyAvatar: async () => {
      const { sessionEpoch } = get();
      const me = get().currentUser;
      if (!me) return;
      if (get().isPreviewMode) {
        set((s) => {
          const cur = s.currentUser;
          if (!cur) return s;
          const nextMe: V1User = { ...cur, avatarUrl: undefined };
          return {
            currentUser: nextMe,
            members: {
              ...s.members,
              [cur.id]: { ...(s.members[cur.id] || nextMe), avatarUrl: undefined },
            },
          };
        });
        return;
      }

      const res = await apiV1.deleteMyAvatar();
      if (get().sessionEpoch !== sessionEpoch) return;
      const u = (res.user || {}) as Record<string, unknown>;
      const restoredUrl =
        typeof res.avatarUrl === "string" && res.avatarUrl.trim()
          ? res.avatarUrl.trim()
          : typeof u.avatarUrl === "string" && u.avatarUrl.trim()
          ? u.avatarUrl.trim()
          : undefined;

      set((s) => {
        const cur = s.currentUser;
        if (!cur) return s;
        const nextMe: V1User = { ...cur, avatarUrl: restoredUrl };
        return {
          currentUser: nextMe,
          members: {
            ...s.members,
            [cur.id]: { ...(s.members[cur.id] || nextMe), avatarUrl: restoredUrl },
          },
        };
      });
    },

    setMemberRemark: async (userId, remark) => {
      const { sessionEpoch } = get();
      const targetId = userId.trim();
      if (!targetId) return;
      const cleanedRemark = remark.trim();
      let serverMember: Record<string, unknown> | undefined;
      if (!get().isPreviewMode) {
        const res = await apiV1.setMemberRemark(targetId, cleanedRemark);
        if (get().sessionEpoch !== sessionEpoch) return;
        if (res.member && typeof res.member === "object") {
          serverMember = res.member;
        }
      }

      set((s) => {
        const prev = s.members[targetId];
        const nextMembers = { ...s.members };
        if (serverMember) {
          upsertRawMemberRecord(nextMembers, {
            ...prev,
            ...serverMember,
            id: targetId,
            remark: cleanedRemark || "",
          });
        } else {
          const fallbackBase =
            prev?.nickname || prev?.handle || prev?.displayName || targetId;
          const nextDisplayName = cleanedRemark || fallbackBase;
          nextMembers[targetId] = {
            ...(prev || { id: targetId, role: "member" as const }),
            id: targetId,
            remark: cleanedRemark || undefined,
            displayName: nextDisplayName,
          };
        }

        const resolvedMember = nextMembers[targetId];
        const newDisplayName = resolvedMember?.displayName || cleanedRemark || targetId;

        const nextConversations = { ...s.conversations };
        for (const [cid, conv] of Object.entries(s.conversations)) {
          let updatedConv = conv;
          if (
            conv.kind === "direct" &&
            conv.memberIds.includes(targetId) &&
            targetId !== s.currentUser?.id
          ) {
            updatedConv = { ...updatedConv, title: newDisplayName };
          }
          if (conv.lastMessageSenderId === targetId) {
            updatedConv = { ...updatedConv, lastMessageSenderName: newDisplayName };
          }
          if (updatedConv !== conv) {
            nextConversations[cid] = updatedConv;
          }
        }

        const nextMessagesByConv: Record<string, V1Message[]> = {};
        for (const [cid, list] of Object.entries(s.messagesByConv)) {
          let changed = false;
          const mappedList = list.map((msg) => {
            if (msg.senderId === targetId && msg.senderName !== newDisplayName) {
              changed = true;
              return { ...msg, senderName: newDisplayName };
            }
            return msg;
          });
          nextMessagesByConv[cid] = changed ? mappedList : list;
        }

        return {
          members: nextMembers,
          conversations: nextConversations,
          messagesByConv: nextMessagesByConv,
        };
      });
    },

    setConversationNotificationLevel: async (conversationId, level) => {
      const { sessionEpoch, conversations, isPreviewMode } = get();
      const prevConv = conversations[conversationId];
      if (!prevConv) return;
      if (isPreviewMode) return showNotificationLevel(conversationId, level);
      const active = notificationWrites.get(conversationId);
      if (active) {
        active.desired = level;
        showNotificationLevel(conversationId, level);
        return active.done;
      }
      // Serialize per conversation so rapid changes also commit in the intended order.
      const pending = { confirmed: prevConv.notificationLevel, desired: level, submitted: level, done: Promise.resolve() };
      notificationWrites.set(conversationId, pending);
      const current = () => get().sessionEpoch === sessionEpoch && notificationWrites.get(conversationId) === pending;
      showNotificationLevel(conversationId, level);
      pending.done = (async () => {
        while (current()) {
          pending.submitted = pending.desired;
          try {
            await apiV1.updateConversationNotification(conversationId, pending.submitted);
            pending.confirmed = pending.submitted;
          } catch {
            if (!current() || pending.submitted !== pending.desired) continue;
            notificationWrites.delete(conversationId);
            showNotificationLevel(conversationId, pending.confirmed);
            useEmoteStore.getState().showToast("提醒设置保存失败，请重试");
            return;
          }
          if (current() && pending.submitted === pending.desired) notificationWrites.delete(conversationId);
        }
      })();
      return pending.done;
    },

    dismissSystemAnnouncement: async () => {
      const ann = get().systemAnnouncement;
      if (!ann) return;
      const key = `${ann.id}:${ann.updatedAt || ""}`;
      set((s) => ({
        dismissedAnnouncementKey: key,
        systemAnnouncement: s.systemAnnouncement
          ? { ...s.systemAnnouncement, shouldShow: false }
          : null,
        userPreferences: {
          ...s.userPreferences,
          ackAnnouncementId: ann.id,
        },
      }));
      if (!get().isPreviewMode && ann.id) {
        await apiV1.ackAnnouncement(ann.id).catch(() => {});
      }
    },

    setBoundEmailLocal: (email) => {
      set({ boundEmail: email.trim() });
    },
  };
});
