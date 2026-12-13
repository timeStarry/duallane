import { ForwardMessageDialog } from "./ForwardMessageDialog";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  AtSign,
  Bookmark,
  Check,
  CheckCheck,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText,
  Forward,
  Heart,
  Image as ImageIcon,
  LogOut,
  MessageSquareText,
  MoreHorizontal,
  PanelRightOpen,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Reply,
  RotateCcw,
  Search,
  SendHorizontal,
  Settings2,
  ShieldCheck,
  Slash,
  Smile,
  UserCheck,
  Upload,
  X,
} from "lucide-react";
import { isImeCompositionEnter } from "@/workspace-composer-ime";
import { useEmoteStore } from "@/entities/emote/store";
import { useLaneStore } from "@/entities/lane/store";
import {
  useWorkspaceStore,
  type V1Message,
} from "@/entities/workspace/store";
import { apiV1, type BotCommandSpec } from "@/shared/lib/api-v1";
import { useCompactViewport } from "@/shared/lib/use-compact-viewport";
import {
  analyzeLongMessage,
  useDisplayPrefsStore,
} from "@/shared/lib/display-prefs";
import { formatAttachmentSize, triggerBrowserDownload } from "@/shared/lib/download";
import { scrubP2PRoomFromUrl } from "@/shared/lib/p2p-lane";
import { canPreviewWorkspaceImage } from "@/workspace-image-files";
import { useRecentEmojisStore } from "@/shared/lib/recent-emojis-v1";
import {
  Avatar,
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverAnchor,
  PopoverTrigger,
  Tooltip,
} from "@/shared/ui";
import { PrivateMessageBubble } from "@/widgets/PrivateMessageBubble";
import { PrivateRoomAction } from "@/widgets/PrivateRoomAction";
import { canForwardMessage, useMessageSelection } from "@/widgets/useMessageSelection";
import { useWorkspaceMessageEdit } from "@/widgets/useWorkspaceMessageEdit";
import {
  appendDraftMention, BROADCAST_WARNING, canEditMessageBody, changeDraftReply, editDraftText, unsafeMemberBroadcast,
} from "@/entities/workspace/draft-mentions";
import type { DraftMention } from "@/shared/lib/draft-db";
import { useWorkspaceUploads } from "@/widgets/useWorkspaceUploads";
import { DualLaneCardKit } from "@/widgets/DualLaneCardKit";
import { WorkspaceCardView } from "@/widgets/WorkspaceCardView";
import {
  EmoteStickerPopover,
  extractFavoritableSource,
  isEmotePackShareOnlyMessage,
  isJumboStickerMessage,
  MessageRichContent,
  ReactionKeyDisplay,
  ReactionPickerPopoverContent,
} from "@/widgets/EmoteSystem";
import { cn } from "@/shared/lib/cn";
import { useAutocompleteScroll } from "@/shared/lib/autocomplete-scroll";
import { EMPTY_GAPS, visibleHistoryGaps } from "@/entities/workspace/history-window";
import { HistoryGap, HistoryNotice } from "./HistoryControls";
import { SearchReturnButton } from "./SearchReturnButton";
import { isReadAnchor, resolveReturnUnread, unreadMessage } from "@/entities/workspace/unread";
import { timelineContinuations } from "@/features/conversation/message-grouping";

const DIRECT_BOTTOM_THRESHOLD = 52;
const HUGE_PASTE_CHAR_THRESHOLD = 6000;
const TIMELINE_BOTTOM_DISTANCE = 48;
const EMPTY_MESSAGES: V1Message[] = [];
const EMPTY_INCOMING_IDS: readonly string[] = [];
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function isForegroundDocument(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

function atTimelineBottom(timeline: HTMLElement): boolean {
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= TIMELINE_BOTTOM_DISTANCE;
}

function fitComposerHeight(field: HTMLTextAreaElement) {
  // An empty textarea measures its (visually hidden) long placeholder as wrapped text.
  field.style.height = "";
  if (field.value) field.style.height = `${Math.min(132, field.scrollHeight)}px`;
}

function insertComposerText(
  field: HTMLInputElement | HTMLTextAreaElement | null,
  text: string,
  commit: (value: string, cursor: number) => void,
  range?: { start: number; end: number },
) {
  if (!field) return;
  const start = range?.start ?? field.selectionStart ?? field.value.length;
  // Keep the native selection even when the picker has taken focus.
  field.setRangeText(text, start, range?.end ?? field.selectionEnd ?? start, "end");
  commit(field.value, start + text.length);
  field.focus({ preventScroll: true });
}

function isSameLocalCalendarDay(isoA: string, isoB: string): boolean {
  const dA = new Date(isoA);
  const dB = new Date(isoB);
  if (Number.isNaN(dA.getTime()) || Number.isNaN(dB.getTime())) return true;
  return (
    dA.getFullYear() === dB.getFullYear() &&
    dA.getMonth() === dB.getMonth() &&
    dA.getDate() === dB.getDate()
  );
}

const messageClock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", hour12: false,
});

function formatDateDividerLabel(iso: string): string {
  const target = new Date(iso);
  if (Number.isNaN(target.getTime())) return "";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate()
  ).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (target.getFullYear() === now.getFullYear()) {
    return `${target.getMonth() + 1}月${target.getDate()}日`;
  }
  return `${target.getFullYear()}年${target.getMonth() + 1}月${target.getDate()}日`;
}

const DEFAULT_FALLBACK_SLASH_COMMANDS: BotCommandSpec[] = [
  { command: "summarize", description: "总结对话与线程要点" },
  { command: "poll", description: "发起交互式投票卡片" },
];

export function TimelinePane() {
  const sessionEpoch = useWorkspaceStore((state) => state.sessionEpoch);
  // Retire every account-scoped edit and upload, without remounting the
  // independent private reader when the Workspace socket loses its session.
  return (
    <>
      <WorkspaceTimelinePane key={sessionEpoch} />
      <PrivateTimelinePane />
    </>
  );
}

function PrivateTimelinePane() {
  const { activeLane, directMatch, mobileView, setMobileView, setSearchOpen } = useLaneStore();
  const {
    p2pRoom,
    p2pSessionEpoch,
    createP2PRoom,
    p2pMessages,
    p2pDraft,
    setP2PDraft,
    sendP2PMessage,
    sendP2PFile,
  } = useWorkspaceStore();
  const [isComposingIme, setIsComposingIme] = useState(false);
  useIsomorphicLayoutEffect(() => {
    setIsComposingIme(false);
  }, [activeLane, p2pSessionEpoch]);
  const [copyFeedback, setCopyFeedback] = useState<{ epoch: number; copied: boolean } | null>(null);
  useEffect(() => {
    if (!copyFeedback) return;
    const timer = window.setTimeout(() => setCopyFeedback(null), copyFeedback.copied ? 1800 : 4500);
    return () => window.clearTimeout(timer);
  }, [copyFeedback]);
  const directComposerRef = useRef<HTMLInputElement | null>(null);
  const [privateUpload, setPrivateUpload] = useState<{ epoch: number; error?: string } | null>(null);
  const p2pScrollRef = useRef<HTMLDivElement | null>(null);
  const p2pContentRef = useRef<HTMLDivElement | null>(null);
  const pinnedP2PRoomRef = useRef<{ epoch: number; lastId?: string } | null>(null);
  const [showDirectJump, setShowDirectJump] = useState(false);
  // Null follows the latest message. Zero is a valid position at the start of history.
  const directReadingTop = useRef<number | null>(null);
  const p2pFileInputRef = useRef<HTMLInputElement | null>(null);

  const setDirectFollowing = useCallback((following: boolean) => {
    const wasFollowing = directReadingTop.current === null;
    directReadingTop.current = following ? null : Math.max(0, p2pScrollRef.current?.scrollTop ?? 0);
    if (following !== wasFollowing) setShowDirectJump(!following);
  }, []);

  const jumpToDirectBottom = useCallback(() => {
    setDirectFollowing(true);
    const list = p2pScrollRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [setDirectFollowing]);

  const lastDirectMessage = p2pMessages.at(-1);
  const lastDirectId = lastDirectMessage?.id;
  const lastDirectOwn = lastDirectMessage?.isOwn;
  useIsomorphicLayoutEffect(() => {
    const previous = pinnedP2PRoomRef.current;
    if (activeLane !== "p2p") {
      if (previous?.epoch !== p2pSessionEpoch) setDirectFollowing(true);
      return;
    }
    pinnedP2PRoomRef.current = { epoch: p2pSessionEpoch, lastId: lastDirectId };
    // A queued message changing from sent to delivered is not a new send.
    const newSend = lastDirectId !== previous?.lastId && lastDirectOwn;
    const top = directReadingTop.current;
    if (previous?.epoch !== p2pSessionEpoch || !previous.lastId || top === null || newSend) {
      jumpToDirectBottom();
    } else {
      const list = p2pScrollRef.current;
      if (list && list.clientHeight && list.scrollTop !== top) list.scrollTop = top;
    }
  }, [activeLane, mobileView, p2pSessionEpoch, lastDirectId, lastDirectOwn, jumpToDirectBottom, setDirectFollowing]);

  const directTarget = activeLane === "p2p" && directMatch?.epoch === p2pSessionEpoch
    ? directMatch.messageId : null;

  useEffect(() => {
    if (!directMatch) return;
    const row = directTarget && p2pScrollRef.current?.querySelector<HTMLElement>(
      `[data-direct-message-id="${CSS.escape(directTarget)}"]`
    );
    if (row) {
      row.scrollIntoView({ block: "center" });
      const list = p2pScrollRef.current;
      if (list && list.clientHeight > 0) {
        setDirectFollowing(list.scrollHeight - list.clientHeight - list.scrollTop < DIRECT_BOTTOM_THRESHOLD);
      }
    }
    const timer = window.setTimeout(() => {
      if (useLaneStore.getState().directMatch === directMatch) useLaneStore.setState({ directMatch: null });
    }, row ? 2400 : 0);
    return () => window.clearTimeout(timer);
  }, [directMatch, directTarget, setDirectFollowing]);

  const hasP2PMessages = p2pMessages.length > 0;
  useEffect(() => {
    if (
      activeLane !== "p2p" ||
      typeof ResizeObserver === "undefined" ||
      !p2pContentRef.current ||
      !p2pScrollRef.current
    ) {
      return;
    }
    const scrollEl = p2pScrollRef.current;
    const contentEl = p2pContentRef.current;
    const observer = new ResizeObserver(() => {
      if (!scrollEl.clientHeight) return;
      if (directReadingTop.current === null) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      } else if (scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop <= 1) {
        setDirectFollowing(true);
      }
    });
    observer.observe(contentEl);
    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [activeLane, p2pSessionEpoch, hasP2PMessages, setDirectFollowing]);

  if (activeLane === "p2p") {
    const peerStatusLabel = p2pRoom
      ? p2pRoom.status === "peer_connected"
        ? "对端已连接 · 2/2 在线"
        : p2pRoom.status === "waiting_peer"
          ? "等待对端加入 · 仅本机在线 1/2"
          : p2pRoom.status === "connecting"
            ? "正在连接信令服务…"
            : p2pRoom.status === "room_not_found"
              ? "房间不存在或已过期"
              : p2pRoom.status === "room_full"
                ? "房间已满 (2/2)"
                : "信令未连接"
      : "";

    const hasRoomError =
      p2pRoom &&
      (p2pRoom.status === "room_not_found" ||
        p2pRoom.status === "room_full" ||
        p2pRoom.status === "disconnected" ||
        p2pRoom.status === "error");

    const copiedLink = copyFeedback?.epoch === p2pSessionEpoch && copyFeedback.copied;
    const copyFailed = copyFeedback?.epoch === p2pSessionEpoch && !copyFeedback.copied;
    const isCurrentRoom = () => useWorkspaceStore.getState().p2pSessionEpoch === p2pSessionEpoch;
    const copyInvite = async () => {
      if (!isCurrentRoom() || !p2pRoom?.shareUrl) return;
      try {
        await navigator.clipboard.writeText(p2pRoom.shareUrl);
        if (isCurrentRoom()) setCopyFeedback({ epoch: p2pSessionEpoch, copied: true });
      } catch {
        if (isCurrentRoom()) setCopyFeedback({ epoch: p2pSessionEpoch, copied: false });
      }
    };
    const p2pFileError = privateUpload?.epoch === p2pSessionEpoch ? privateUpload.error : "";
    const uploadingP2PFile = privateUpload?.epoch === p2pSessionEpoch && !p2pFileError;
    const handleP2PFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || []);
      e.target.value = "";
      if (files.length === 0) return;
      if (!isCurrentRoom()) return;
      setPrivateUpload({ epoch: p2pSessionEpoch });
      try {
        for (const file of files) {
          if (!isCurrentRoom()) return;
          await sendP2PFile(file);
        }
        if (isCurrentRoom()) setPrivateUpload(null);
      } catch (err) {
        if (isCurrentRoom()) setPrivateUpload({
          epoch: p2pSessionEpoch,
          error: err instanceof Error ? err.message : "加密文件发送失败",
        });
      }
    };

    return (
      <section
        aria-label="私密直连对话"
        className={cn(
          "flex flex-1 flex-col min-w-0 min-h-0 h-full bg-dl-surface-canvas/35",
          mobileView === "list" && "max-compact:hidden"
        )}
      >
        <header className="dl-glass-chrome border-b border-dl-border-hairline px-5 max-compact:px-3.5 max-narrow:px-2.5 py-3 max-narrow:py-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <IconButton
                variant="ghost"
                size="sm"
                className="hidden max-compact:inline-flex max-compact:size-11 shrink-0"
                onClick={() => {
                  scrubP2PRoomFromUrl("/");
                  setMobileView("list");
                }}
                label="返回列表"
              >
                <ChevronLeft className="size-4" strokeWidth={2} />
              </IconButton>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-dl-lane-direct/16 text-dl-lane-direct max-narrow:hidden">
                <ShieldCheck className="size-[18px]" strokeWidth={1.9} />
              </div>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-sm font-semibold text-dl-text-primary">
                  {p2pRoom ? (
                    <>
                      <span className="max-compact:hidden">{`私密直连 · #${p2pRoom.roomId}`}</span>
                      <span className="hidden max-compact:inline">{`直连 #${p2pRoom.roomId.slice(0, 7)}`}</span>
                    </>
                  ) : "私密直连"}
                </h1>
              </div>
            </div>

            {p2pRoom && (
              <div className="flex items-center gap-1 shrink-0">
                <IconButton
                  variant="ghost"
                  className="hidden shrink-0 max-compact:inline-flex max-compact:size-11"
                  label="查找直连消息"
                  onClick={() => setSearchOpen(true)}
                >
                  <Search className="size-[18px]" strokeWidth={1.85} />
                </IconButton>
                {p2pRoom.shareUrl && (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={copiedLink ? "已复制链接" : "复制加密链接"}
                    className="gap-1.5 shrink-0 max-compact:h-11 max-narrow:w-11 max-narrow:px-0"
                    onClick={() => void copyInvite()}
                  >
                    {copiedLink ? (
                      <>
                        <Check className="size-3.5 shrink-0 text-dl-success" strokeWidth={2} />
                        <span className="max-narrow:hidden">已复制链接</span>
                      </>
                    ) : (
                      <>
                        <Copy className="size-3.5 shrink-0" strokeWidth={1.8} />
                        <span className="max-narrow:hidden">复制加密链接</span>
                      </>
                    )}
                  </Button>
                )}
                <PrivateRoomAction action="leave">
                  <IconButton
                    variant="ghost"
                    size="sm"
                    className="shrink-0 text-dl-text-secondary hover:text-dl-danger max-compact:size-11"
                    label="退出直连房间"
                  >
                    <LogOut className="size-4" strokeWidth={1.85} />
                  </IconButton>
                </PrivateRoomAction>
              </div>
            )}
          </div>

          {p2pRoom && (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
              <span
                data-testid="p2p-peer-status"
                role="status"
                aria-live="polite"
                className={cn(
                  "inline-flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-semibold",
                  p2pRoom.status === "peer_connected"
                    ? "bg-dl-success/16 text-dl-success"
                    : p2pRoom.status === "waiting_peer" || p2pRoom.status === "connecting"
                      ? "bg-dl-warning/16 text-dl-warning"
                      : "bg-dl-danger/14 text-dl-danger"
                )}
              >
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full shrink-0",
                    p2pRoom.status === "peer_connected"
                      ? "bg-dl-success"
                      : p2pRoom.status === "waiting_peer" || p2pRoom.status === "connecting"
                        ? "bg-dl-warning"
                        : "bg-dl-danger"
                  )}
                />
                <span className="truncate">{peerStatusLabel}</span>
              </span>
              <span className="truncate text-[11px] text-dl-lane-direct">
                指纹 {p2pRoom.keyFingerprint}
              </span>
            </div>
          )}
        </header>

        {copyFailed && (
          <div role="status" className="bg-warning-soft px-4 py-2 text-sm text-warning">
            未能复制，请在地址栏复制完整邀请链接。
          </div>
        )}
        {hasRoomError && p2pRoom && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-dl-danger/25 bg-dl-danger/10 px-5 max-compact:px-3 py-2 text-xs text-dl-danger">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="size-4 shrink-0" strokeWidth={2} />
              <span className="break-words">
                {p2pRoom.errorMessage || "直连房间连接异常，请重新创建加密房间。"}
              </span>
            </div>
            <PrivateRoomAction action="replace">
              <Button size="sm" variant="secondary" className="shrink-0 max-compact:h-11">
                重新创建加密房间
              </Button>
            </PrivateRoomAction>
          </div>
        )}

        {p2pRoom?.keyMismatchWarning && (
          <div className="flex items-start gap-2 border-b border-dl-warning/30 bg-dl-warning/12 px-5 max-compact:px-3 py-2 text-xs text-dl-warning">
            <AlertCircle className="size-4 shrink-0 mt-0.5" strokeWidth={2} />
            <span>
              检测到无法解密的对端密文：双方链接中的 #k= 密钥不一致，请重新复制完整加密链接发送给对方。
            </span>
          </div>
        )}

        <div
          ref={p2pScrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (el.clientHeight > 0) setDirectFollowing(dist < DIRECT_BOTTOM_THRESHOLD);
          }}
          className="dl-scroll flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-5 max-compact:px-3 py-4 [overflow-anchor:none]"
        >
          {!p2pRoom ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-dl-lane-direct/14 text-dl-lane-direct">
                <ShieldCheck className="size-6" strokeWidth={1.75} />
              </div>
              <div className="text-sm font-semibold text-dl-text-primary">
                创建端到端加密临时会话
              </div>
              <Button
                size="sm"
                variant="secondary"
                className="border-dl-lane-direct/35 bg-dl-lane-direct/15 text-dl-lane-direct hover:bg-dl-lane-direct/25"
                onClick={() => void createP2PRoom()}
              >
                <Plus className="size-3.5" strokeWidth={2} />
                立即创建加密房间
              </Button>
            </div>
          ) : p2pMessages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
              <div className="dl-glass-elevated w-full max-w-md rounded-2xl border border-dl-border-hairline p-5 max-narrow:p-3.5 space-y-2.5">
                <div className="text-sm font-semibold text-dl-text-primary">
                  {hasRoomError
                    ? "加密房间不可用"
                    : p2pRoom.status === "peer_connected"
                      ? "对端已连接 · 2/2 在线"
                      : "等待对端加入（1/2）"}
                </div>
                {(hasRoomError || p2pRoom.status !== "peer_connected") && (
                  <p className="text-xs leading-relaxed text-dl-text-secondary">
                    {hasRoomError
                      ? p2pRoom.errorMessage || "链接中的房间或密钥已失效，请重新创建加密房间。"
                      : "复制下方邀请链接发送给对方，即可开始加密对话。"}
                  </p>
                )}
                {p2pRoom.status !== "peer_connected" && !hasRoomError && p2pRoom.shareUrl && (
                  <div className="pt-1">
                    <Button
                      size="sm"
                      variant="secondary"
                      className="max-w-full gap-1.5 border-dl-lane-direct/35 bg-dl-lane-direct/15 text-dl-lane-direct hover:bg-dl-lane-direct/25"
                      onClick={() => void copyInvite()}
                    >
                      <Copy className="size-3.5 shrink-0" strokeWidth={1.8} />
                      <span className="truncate">
                        {copiedLink ? "已复制邀请链接" : "复制邀请链接"}
                      </span>
                    </Button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div ref={p2pContentRef} className="space-y-2.5 min-w-0">
              {p2pMessages.map((message) => (
                <PrivateMessageBubble
                  key={message.id}
                  message={message}
                  highlighted={directTarget === message.id}
                />
              ))}
            </div>
          )}
        </div>

        {p2pRoom && (
          <div className="relative px-5 max-compact:px-3 max-narrow:px-2.5 pb-4 max-narrow:pb-3 pt-1.5 space-y-1.5">
            {showDirectJump && hasP2PMessages && (
              <IconButton
                type="button"
                variant="secondary"
                label="回到最新消息"
                className="dl-glass-elevated absolute right-4 -top-12 z-20 size-11 rounded-full border border-dl-border-hairline text-dl-lane-direct shadow-md"
                onClick={jumpToDirectBottom}
              >
                <ArrowDown className="size-5" strokeWidth={2} />
              </IconButton>
            )}
            {p2pFileError && (
              <div className="rounded-xl border border-dl-danger/30 bg-dl-danger/10 px-3 py-1.5 text-xs text-dl-danger">
                {p2pFileError}
              </div>
            )}
            <form
              key={p2pSessionEpoch}
              onSubmit={(e) => {
                e.preventDefault();
                if (isCurrentRoom() && !isComposingIme) void sendP2PMessage(p2pDraft);
              }}
              className="dl-glass-pill flex items-center gap-1.5 rounded-2xl border border-dl-border-hairline px-3 max-narrow:px-2 py-2 max-narrow:py-1.5"
            >
              <input
                ref={p2pFileInputRef}
                type="file"
                className="hidden"
                aria-label="选择端到端加密传输文件"
                onChange={(e) => void handleP2PFileSelect(e)}
              />
              <IconButton
                type="button"
                size="sm"
                variant="ghost"
                className="shrink-0 rounded-xl text-dl-text-secondary hover:text-dl-lane-direct max-compact:size-11"
                disabled={Boolean(hasRoomError) || uploadingP2PFile}
                label="发送加密文件"
                onClick={() => p2pFileInputRef.current?.click()}
              >
                <Paperclip className="size-4" strokeWidth={1.85} />
              </IconButton>
              <EmoteStickerPopover
                lane="p2p"
                disabled={Boolean(hasRoomError) || isComposingIme}
                onInsertText={(text) => {
                  if (isCurrentRoom() && !isComposingIme) insertComposerText(directComposerRef.current, text, setP2PDraft);
                }}
              />
              <input
                ref={directComposerRef}
                value={p2pDraft}
                onCompositionStart={() => setIsComposingIme(true)}
                onCompositionEnd={() => setIsComposingIme(false)}
                onChange={(e) => setP2PDraft(e.target.value)}
                onKeyDown={(e) => {
                  // A single-line input otherwise implicitly submits its form
                  // when Safari confirms an IME candidate with Enter.
                  if ((isComposingIme && e.key === "Enter") || isImeCompositionEnter(e.nativeEvent)) e.preventDefault();
                }}
                placeholder={p2pRoom.status === "peer_connected" ? "直连消息" : "连接后发送"}
                aria-label="发送端到端加密消息"
                className="min-w-0 flex-1 bg-transparent text-sm max-compact:min-h-11 max-compact:text-base text-dl-text-primary placeholder:text-dl-text-tertiary focus:outline-none"
              />
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                aria-label={p2pRoom.status === "peer_connected" ? "加密发送" : "暂存待发"}
                disabled={!p2pDraft.trim() || Boolean(hasRoomError)}
                className="shrink-0 gap-1.5 max-compact:h-11 max-narrow:px-2.5 border-transparent bg-dl-lane-direct text-dl-on-direct hover:brightness-105 disabled:opacity-40"
              >
                <SendHorizontal className="size-3.5 shrink-0" strokeWidth={2} />
                <span className="max-narrow:hidden">
                  {p2pRoom.status === "peer_connected" ? "加密发送" : "暂存待发"}
                </span>
                <span className="hidden max-narrow:inline">
                  {p2pRoom.status === "peer_connected" ? "发送" : "暂存"}
                </span>
              </Button>
            </form>
          </div>
        )}
      </section>
    );
  }
  return null;
}

function WorkspaceTimelinePane() {
  const {
    activeLane,
    entryView,
    mobileView,
    inspectorOpen,
    settingsOpen,
    adminConsoleOpen,
    searchOpen,
    lightboxOpen,
    setMobileView,
    openThreadInspector,
    openDetailsInspector,
    openFileInspector,
    openLightbox,
    openProfileModal,
    openSearchInConversation,
    pendingMention,
    clearPendingMention,
  } = useLaneStore();
  const {
    isPreviewMode,
    currentUser,
    members,
    conversations,
    activeConversationId,
    conversationEntry,
    connectionStatus,
    liveIncomingIdsByConv,
    messagesByConv,
    hasMoreBeforeByConv,
    loadingOlderByConv,
    highlightedMessageId,
    drafts,
    sessionEpoch,
    typingByConv,
    recalledDrafts,
    recalledMessageIds,
    setDraft,
    loadOlderMessages,
    historyGapsByConv,
    historyTarget,
    dismissHistoryTarget,
    loadConversationMessages,
    markVisibleConversationRead,
    retryWorkspaceMessage,
    sendWorkspaceMessage,
    recallWorkspaceMessage,
    toggleReaction,
    togglePinMessage,
    jumpToMessage,
    clearHighlightedMessage,
    triggerCardAction,
    setMemberRemark,
  } = useWorkspaceStore();
  const {
    collapseImagesByDefault,
    collapseStickersByDefault,
    collapseLongMessagesByDefault,
    messageOverrides,
    setMessageOverride,
    toggleMessageCollapse,
  } = useDisplayPrefsStore();

  const [pinIndex, setPinIndex] = useState(0);
  const reactionAfterMenuRef = useRef<string | null>(null);
  const [openReactionPickerMsgId, setOpenReactionPickerMsgId] = useState<string | null>(null);
  const [remarkModalTarget, setRemarkModalTarget] = useState<{
    userId: string;
    displayName: string;
    originalNickname?: string;
  } | null>(null);
  const [remarkModalDraft, setRemarkModalDraft] = useState("");
  const [savingRemarkModal, setSavingRemarkModal] = useState(false);
  const [hugePasteByConv, setHugePasteByConv] = useState<
    Record<string, { text: string; offset: number; replaced: string } | undefined>
  >({});
  const [isComposingIme, setIsComposingIme] = useState(false);
  const [topicsPopoverOpen, setTopicsPopoverOpen] = useState(false);
  const [remoteThreadsByConv, setRemoteThreadsByConv] = useState<
    Record<
      string,
      Array<{
        rootMessageId: string;
        threadTitle?: string;
        rootAuthorName: string;
        rootPlainText: string;
        replyCount: number;
        lastRepliedAt: string;
        lastAuthorName: string;
        lastPlainText: string;
      }>
    >
  >({});
  const draftEntry = activeConversationId ? drafts[activeConversationId] : undefined;
  const replyToId = draftEntry?.replyToMessageId;

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const selectedDraftRange = useRef<{ start: number; end: number } | undefined>(undefined);
  const {
    pendingAttachments, uploadingWorkspaceFile, workspaceUploadError,
    uploadWorkspaceFiles, removePendingAttachment, clearPendingAttachments,
  } = useWorkspaceUploads(activeConversationId, sessionEpoch);
  const [cursorPos, setCursorPos] = useState<number | null>(null);
  const [mentionMenuIdx, setMentionMenuIdx] = useState(0);
  const [slashMenuIdx, setSlashMenuIdx] = useState(0);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState("");
  const composerKey = `${activeLane}:${sessionEpoch}:${activeConversationId}`;
  useIsomorphicLayoutEffect(() => {
    setCursorPos(null);
    selectedDraftRange.current = undefined;
    setDismissedTriggerKey("");
    setMentionMenuIdx(0);
    setSlashMenuIdx(0);
    setIsComposingIme(false);
  }, [composerKey]);

  const [convBotCommandsByConv, setConvBotCommandsByConv] = useState<
    Record<string, BotCommandSpec[]>
  >({});
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [foreground, setForeground] = useState(isForegroundDocument);
  const [dismissedUnreadRevision, setDismissedUnreadRevision] = useState<number | null>(null);
  const [consumedUnreadRevision, setConsumedUnreadRevision] = useState<number | null>(null);
  const unreadDividerRef = useRef<HTMLDivElement | null>(null);
  const unreadBarRef = useRef<HTMLDivElement | null>(null);
  const pendingUnreadJump = useRef<string | null>(null);
  const localUnreadJump = useRef<number | null>(null);
  const [returnUnread, setReturnUnread] = useState<(ReturnType<typeof resolveReturnUnread> & { revision: number }) | null>(null);
  const [seenIncomingState, setSeenIncomingState] = useState<{
    revision: number | undefined;
    ids: ReadonlySet<string>;
  }>({ revision: undefined, ids: new Set() });
  const compactViewport = useCompactViewport();
  const chatVisible = activeLane === "workspace" && entryView === "workspace" && (!compactViewport || mobileView === "chat");
  const canReadTimeline = chatVisible && foreground && !(compactViewport && inspectorOpen) && !settingsOpen &&
    !adminConsoleOpen && !searchOpen && !lightboxOpen;
  const entryRevisionRef = useRef<number | undefined>(undefined);
  const readCandidateRef = useRef<{
    conversationId: string;
    tailId: string;
    anchorId: string;
  } | null>(null);
  const programmaticScrollLockUntilRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const timelineContentRef = useRef<HTMLDivElement | null>(null);
  const pinnedConvRef = useRef<{ convId: string | null; populated: boolean }>({
    convId: null,
    populated: false,
  });
  const isNearBottomRef = useRef<boolean>(true);
  const wsFileInputRef = useRef<HTMLInputElement | null>(null);
  const latestMessageRef = useRef<V1Message | undefined>(undefined);
  const dragDepthRef = useRef(0);
  const lastTypingSentAtRef = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelTypingNotice = useCallback(() => {
    clearTimeout(typingTimer.current);
    typingTimer.current = undefined;
  }, []);

  const activeConv = activeConversationId ? conversations[activeConversationId] : undefined;
  const activeEntry = conversationEntry?.conversationId === activeConversationId ? conversationEntry : null;
  const rawMessages = activeConversationId ? messagesByConv[activeConversationId] || EMPTY_MESSAGES : EMPTY_MESSAGES;
  const messages = useMemo(
    () => rawMessages.filter((message) => !message.hiddenByCurrentUser),
    [rawMessages]
  );
  const gapIds = (activeConversationId && historyGapsByConv[activeConversationId]) || EMPTY_GAPS;
  const gaps = useMemo(() => visibleHistoryGaps(rawMessages, gapIds), [rawMessages, gapIds]);
  const liveIncomingIds = activeConversationId ? liveIncomingIdsByConv[activeConversationId] || EMPTY_INCOMING_IDS : EMPTY_INCOMING_IDS;
  const activeSeenIds =
    seenIncomingState.revision === activeEntry?.revision ? seenIncomingState.ids : undefined;
  const unseenIncomingIds = new Set(
    liveIncomingIds.filter((id) => !(activeSeenIds?.has(id) ?? false))
  );
  const liveUnreadBelow = messages.filter((message) => unseenIncomingIds.has(message.id) &&
    (message.creationSeq ?? Infinity) > (activeConv?.lastReadSeq ?? -1) && unreadMessage(message, currentUser?.id));
  const unreadBelowCount = liveUnreadBelow.length;
  const entryNavigationConsumed =
    activeEntry?.revision !== undefined && consumedUnreadRevision === activeEntry.revision;
  const activeReturnUnread =
    !entryNavigationConsumed && returnUnread?.revision === activeEntry?.revision ? returnUnread : null;
  const returnBoundaryId = activeReturnUnread?.targetId;
  const unreadBoundaryId = returnBoundaryId || (!isNearBottom ? liveUnreadBelow[0]?.id : undefined);
  const continuations = useMemo(() => timelineContinuations(rawMessages, gaps, unreadBoundaryId),
    [rawMessages, gaps, unreadBoundaryId]);

  const recordSeenIncoming = useCallback(
    (revision: number | undefined, ids: readonly string[]) => {
      if (revision === undefined || ids.length === 0) return;
      setSeenIncomingState((prev) => {
        const base = prev.revision === revision ? prev.ids : new Set<string>();
        let changed = prev.revision !== revision;
        for (const id of ids) {
          if (!base.has(id)) {
            changed = true;
            break;
          }
        }
        if (!changed) return prev;
        const next = new Set(base);
        for (const id of ids) next.add(id);
        return { revision, ids: next };
      });
    },
    []
  );
  const unreadBoundaryLabel = returnBoundaryId && !activeReturnUnread?.exact ? "当前可回看的新消息" : "以下为新消息";
  const returnCount = activeReturnUnread?.count ?? activeEntry?.unreadCount ?? 0;
  const returnWindowDetail = activeReturnUnread && !activeReturnUnread.exact
    ? `当前可回看 ${activeReturnUnread.availableCount} 条` : "";
  const completeReturn = activeEntry?.history === "ready" && activeReturnUnread?.exact;
  const unreadBoundaryCount = returnBoundaryId ? activeReturnUnread?.availableCount : undefined;
  const watchedUnreadId = completeReturn && chatVisible && !highlightedMessageId && activeEntry.revision !== dismissedUnreadRevision
    ? returnBoundaryId : undefined;
  const messageMap = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const { selectMode, selectedMsgIds, startSelection, toggleSelected, forward, cancelSelection, chooseRecipient, closeRecipient } =
    useMessageSelection(activeLane === "workspace" ? activeConversationId : null, messageMap);
  const {
    editingMsg, editText, editError, editUnchanged, savingEdit, startEdit, setEditText, cancelEdit, saveEdit,
    editConflict, review, checkingEdit, reviewFailed, reviewEdit, closeReview,
  } = useWorkspaceMessageEdit(activeConversationId, messageMap);
  const editingMessageId = editingMsg?.id;
  useEffect(() => {
    lastTypingSentAtRef.current = 0;
    return cancelTypingNotice;
  }, [cancelTypingNotice, chatVisible, composerKey, editingMessageId]);
  useEffect(() => {
    if (activeLane !== "workspace" || !pendingMention || !activeConversationId ||
        pendingMention.conversationId !== activeConversationId || useLaneStore.getState().pendingMention !== pendingMention) return;
    clearPendingMention();
    if (editingMessageId) {
      useEmoteStore.getState().showToast("编辑消息时不能添加新的提及");
      return;
    }
    const existing = useWorkspaceStore.getState().drafts[activeConversationId];
    const next = appendDraftMention(existing, pendingMention);
    setDraft(activeConversationId, next);
    const field = composerRef.current;
    requestAnimationFrame(() => {
      if (field && field === composerRef.current && field.value === next.text) {
        field.focus({ preventScroll: true });
        field.setSelectionRange(next.text.length, next.text.length);
      }
    });
  }, [activeLane, activeConversationId, clearPendingMention, editingMessageId, pendingMention, setDraft]);
  const normalDraft = draftEntry?.text ?? "";
  const draft = editingMsg ? editText : normalDraft;
  const pinnedMessages = useMemo(() => {
    if (!activeConv) return [];
    return activeConv.pinnedMessageIds
      .map((id) => messageMap.get(id))
      .filter((m): m is V1Message => Boolean(m));
  }, [activeConv, messageMap]);

  const currentPin =
    pinnedMessages.length > 0 ? pinnedMessages[pinIndex % pinnedMessages.length] : null;

  const hasBotInConversation = useMemo(() => {
    if (!activeConv || activeConv.kind === "saved") return false;
    const memberHasBot = activeConv.memberIds.some((id) => {
      const m = members[id];
      return m?.role === "bot" || id.startsWith("usr_bot_") || id.startsWith("usr_system_");
    });
    if (memberHasBot) return true;
    return messages.some(
      (m) =>
        m.kind === "bot" ||
        m.senderId.startsWith("usr_bot_") ||
        m.senderId.startsWith("usr_system_")
    );
  }, [activeConv, members, messages]);

  const directPeer = useMemo(() => {
    if (!activeConv || activeConv.kind !== "direct") return undefined;
    const peerId = activeConv.memberIds.find((id) => id && id !== currentUser?.id);
    return peerId ? members[peerId] : undefined;
  }, [activeConv, currentUser?.id, members]);

  // Load dynamic bot Slash commands for conversations containing bots
  useEffect(() => {
    const convId = activeConv?.id;
    if (activeLane !== "workspace" || isPreviewMode || !convId || !hasBotInConversation) {
      return;
    }
    let cancelled = false;
    void apiV1
      .listConversationBotCommands(convId)
      .then((res) => {
        if (cancelled) return;
        setConvBotCommandsByConv((prev) => ({
          ...prev,
          [convId]: Array.isArray(res.commands) ? res.commands : [],
        }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeLane, isPreviewMode, activeConv?.id, hasBotInConversation]);

  const effectiveSlashCommands = useMemo(() => {
    if (!hasBotInConversation) return [];
    const custom = activeConv ? convBotCommandsByConv[activeConv.id] : undefined;
    return custom && custom.length > 0 ? custom : DEFAULT_FALLBACK_SLASH_COMMANDS;
  }, [activeConv, convBotCommandsByConv, hasBotInConversation]);

  const rawTypingEntries = useMemo(
    () => (activeConv ? typingByConv[activeConv.id] || [] : []),
    [activeConv, typingByConv]
  );
  const activeTypingText = useMemo(() => {
    const valid = rawTypingEntries.filter((entry) => entry.userId !== currentUser?.id);
    if (!valid.length) return "";
    const thinking = valid.filter((item) => item.state === "thinking");
    const people = thinking.length ? thinking : valid;
    const names = people.slice(0, 2).map((item) => item.displayName).join("、");
    return `${names}${people.length > 2 ? `等 ${people.length} 人` : ""} ${thinking.length ? "正在思考…" : "正在输入…"}`;
  }, [rawTypingEntries, currentUser?.id]);

  const mentionAutocomplete = useMemo(() => {
    if (!activeConv || activeConv.kind === "saved" || editingMessageId || isComposingIme) return null;
    const pos = Math.max(0, Math.min(cursorPos ?? draft.length, draft.length));
    const before = draft.slice(0, pos);
    const match = /(?:^|\s)@([^\s@]{0,24})$/u.exec(before);
    if (!match) return null;
    const query = match[1] || "";
    const atIndex = pos - query.length - 1;
    // A recovered personal @所有人 must not default to a broadcast on Enter.
    if (draftEntry?.mentions?.some((item) => item.start === atIndex && item.label === query)) return null;
    const triggerKey = `mention:${atIndex}:${query}`;
    if (dismissedTriggerKey === triggerKey) return null;

    const qLower = query.toLowerCase();
    const items: Array<{
      id: string;
      displayName: string;
      subtitle?: string;
      avatarUrl?: string;
      avatarColor?: string;
      isBot: boolean;
      isAll: boolean;
    }> = [];

    if (
      activeConv.kind === "group" &&
      (!query || "所有人".includes(query) || "all".includes(qLower))
    ) {
      items.push({
        id: "all",
        displayName: "所有人",
        subtitle: "提醒群内全部成员",
        isBot: false,
        isAll: true,
      });
    }

    for (const memberId of activeConv.memberIds) {
      if (!memberId || memberId === currentUser?.id) continue;
      const member = members[memberId];
      if (!member) continue;
      const matchName = member.displayName.toLowerCase().includes(qLower);
      const matchHandle = (member.handle || "").toLowerCase().includes(qLower);
      if (!query || matchName || matchHandle) {
        items.push({
          id: member.id,
          displayName: member.displayName,
          subtitle:
            member.description ||
            (member.role === "bot" ? "机器人 / Agent" : member.handle ? `@${member.handle}` : undefined),
          avatarUrl: member.avatarUrl,
          avatarColor: member.avatarColor,
          isBot:
            member.role === "bot" ||
            member.id.startsWith("usr_bot_") ||
            member.id.startsWith("usr_system_"),
          isAll: false,
        });
      }
    }

    if (items.length === 0) return null;
    return { items, atIndex, endIndex: pos, query, triggerKey };
  }, [activeConv, cursorPos, currentUser?.id, dismissedTriggerKey, draft, draftEntry?.mentions, editingMessageId, isComposingIme, members]);

  const slashAutocomplete = useMemo(() => {
    if (!activeConv || !hasBotInConversation || editingMessageId || isComposingIme) return null;
    if (cursorPos !== null && cursorPos !== draft.length) return null;
    const match = /^\/([a-z0-9_-]{0,24})$/i.exec(draft);
    if (!match) return null;
    const query = (match[1] || "").toLowerCase();
    const triggerKey = `slash:${query}`;
    if (dismissedTriggerKey === triggerKey) return null;
    const items = effectiveSlashCommands.filter(
      (cmd) =>
        !query ||
        cmd.command.toLowerCase().includes(query) ||
        cmd.description.toLowerCase().includes(query)
    );
    if (items.length === 0) return null;
    return { items, query, triggerKey };
  }, [activeConv, cursorPos, dismissedTriggerKey, draft, editingMessageId, effectiveSlashCommands, hasBotInConversation, isComposingIme]);

  const mentionListRef = useAutocompleteScroll({ activeIndex: mentionMenuIdx,
    optionCount: mentionAutocomplete?.items.length ?? 0,
    listKey: mentionAutocomplete ? `${activeConversationId}:${mentionAutocomplete.triggerKey}` : null });
  const slashListRef = useAutocompleteScroll({ activeIndex: slashMenuIdx,
    optionCount: slashAutocomplete?.items.length ?? 0,
    listKey: slashAutocomplete ? `${activeConversationId}:${slashAutocomplete.triggerKey}` : null });

  const scheduleTyping = (convId: string, kind: string) => {
    if (isPreviewMode || kind === "saved" || typingTimer.current !== undefined ||
        Date.now() - lastTypingSentAtRef.current < 2600) return;
    // Let a paste followed immediately by Send finish without racing the message.
    typingTimer.current = setTimeout(() => {
      typingTimer.current = undefined;
      const state = useWorkspaceStore.getState();
      if (document.hidden || state.sessionEpoch !== sessionEpoch || state.activeConversationId !== convId ||
          !state.drafts[convId]?.text.trim() || useLaneStore.getState().activeLane !== "workspace") return;
      lastTypingSentAtRef.current = Date.now();
      void apiV1.sendConversationTyping(convId, "typing").catch(() => {});
    }, 250);
  };

  const copyMessagePlainText = async (plainText: string) => {
    const text = plainText || "";
    if (!text) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        useEmoteStore.getState().showToast("已复制消息内容");
        return;
      }
    } catch {
      // Fallback below
    }
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.style.position = "fixed";
      el.style.opacity = "0";
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      document.body.removeChild(el);
      useEmoteStore.getState().showToast("已复制消息内容");
    } catch {
      // Ignore
    }
  };

  useIsomorphicLayoutEffect(() => {
    if (composerRef.current) fitComposerHeight(composerRef.current);
  }, [draft, composerKey, compactViewport]);

  useIsomorphicLayoutEffect(() => {
    const el = composerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      if (width) fitComposerHeight(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [composerKey]);

  useEffect(() => {
    const update = () => setForeground(isForegroundDocument());
    update();
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  // A visible visit owns the return snapshot even after the list badge is acknowledged.
  useIsomorphicLayoutEffect(() => {
    if (!chatVisible || !activeConversationId) {
      pinnedConvRef.current = { convId: null, populated: false };
      latestMessageRef.current = undefined;
      return;
    }
    const prevPin = pinnedConvRef.current;
    const revision = activeEntry?.revision;
    const needsNewEntry = !activeEntry ||
      (prevPin.convId !== activeConversationId && entryRevisionRef.current === revision);
    if (needsNewEntry && connectionStatus === "connected" && !highlightedMessageId) {
      useWorkspaceStore.getState().selectConversation(activeConversationId);
      return;
    }
    const switchedConv = prevPin.convId !== activeConversationId || entryRevisionRef.current !== revision;

    if (switchedConv) {
      entryRevisionRef.current = revision;
      setSeenIncomingState({ revision, ids: new Set(activeEntry?.incomingAtEntry || []) });
      latestMessageRef.current = messages.at(-1);
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      setIsDraggingFiles(false);
      dragDepthRef.current = 0;
      pinnedConvRef.current = {
        convId: activeConversationId,
        populated: messages.length > 0,
      };
      if (!highlightedMessageId && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
      return;
    }

    if (!prevPin.populated && messages.length > 0) {
      pinnedConvRef.current = {
        convId: activeConversationId,
        populated: true,
      };
      if (!highlightedMessageId && scrollRef.current) {
        isNearBottomRef.current = true;
        setIsNearBottom(true);
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }
  }, [activeConversationId, activeEntry, chatVisible, connectionStatus, highlightedMessageId, messages]);

  useIsomorphicLayoutEffect(() => {
    if (!chatVisible || !activeEntry?.unreadCount || activeEntry.history !== "ready" || entryNavigationConsumed) return;
    const incomingAtEntry = new Set(activeEntry.incomingAtEntry);
    const laterIncomingIds = new Set(liveIncomingIds.filter((id) => !incomingAtEntry.has(id)));
    activeSeenIds?.forEach((id) => { if (!incomingAtEntry.has(id)) laterIncomingIds.add(id); });
    setReturnUnread((previous) => {
      const batch = previous?.revision === activeEntry.revision ? previous.batch : undefined;
      const window = resolveReturnUnread(activeEntry, rawMessages, currentUser?.id, laterIncomingIds, {
        batch, gaps, recalls: recalledMessageIds,
      });
      if (previous?.revision === activeEntry.revision && previous.exact && window.exact &&
          previous.count === window.count && previous.targetId === window.targetId) return previous;
      return { ...window, revision: activeEntry.revision };
    });
  }, [activeEntry, activeSeenIds, chatVisible, currentUser?.id, entryNavigationConsumed, gaps, liveIncomingIds, rawMessages, recalledMessageIds]);

  // Follow the live tail if already there, or after an explicit local send.
  // Historical loads and message edits never contribute to the counter.
  useIsomorphicLayoutEffect(() => {
    if (!chatVisible || !activeConversationId) return;
    const previous = latestMessageRef.current;
    const latest = messages.at(-1);
    latestMessageRef.current = latest;
    const localSend = latest && latest.id !== previous?.id && latest.senderId === currentUser?.id && latest.id.startsWith("opt_");
    if (localSend || isNearBottomRef.current) {
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      if (scrollRef.current && !highlightedMessageId) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
      if (
        canReadTimeline &&
        !highlightedMessageId &&
        activeEntry?.history === "ready" &&
        scrollRef.current &&
        atTimelineBottom(scrollRef.current)
      ) {
        recordSeenIncoming(activeEntry.revision, liveIncomingIds);
      }
    }
  }, [activeConversationId, activeEntry?.history, activeEntry?.revision, canReadTimeline, chatVisible, currentUser?.id, highlightedMessageId, liveIncomingIds, messages, recordSeenIncoming, unreadBoundaryId]);

  const dismissUnreadBar = useCallback((revision: number) => {
    const timeline = scrollRef.current;
    const height = unreadBarRef.current?.offsetHeight;
    if (timeline && height && !isNearBottomRef.current) {
      // The list expands upwards. Keep the reader's line at its screen position.
      timeline.scrollTop = Math.max(0, timeline.scrollTop - height);
    }
    setDismissedUnreadRevision(revision);
  }, []);

  // A visible boundary consumes this visit's shortcut, not the divider or read
  // cursor. Going back to the tail must not announce the same batch again.
  useIsomorphicLayoutEffect(() => {
    const timeline = scrollRef.current;
    const divider = unreadDividerRef.current;
    const revision = activeEntry?.revision;
    if (!watchedUnreadId || revision === undefined || !timeline || !divider) return;
    const view = timeline.getBoundingClientRect();
    const marker = divider.getBoundingClientRect();
    const reclaimed = isNearBottomRef.current ? unreadBarRef.current?.offsetHeight ?? 0 : 0;
    if (marker.height > 0 && marker.top >= view.top - reclaimed && marker.bottom <= view.bottom) {
      dismissUnreadBar(revision);
      return;
    }
    if (typeof IntersectionObserver === "undefined") return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (active && entries.some((entry) => entry.target === divider && entry.isIntersecting && entry.intersectionRatio >= 0.99)) {
        dismissUnreadBar(revision);
      }
    }, { root: timeline, threshold: 0.99 });
    observer.observe(divider);
    return () => { active = false; observer.disconnect(); };
  }, [activeEntry?.revision, watchedUnreadId, dismissUnreadBar]);

  // Start smooth scrolling only after the bar has left the layout. Chromium
  // otherwise clamps the old tail during resize and can cancel the animation.
  useIsomorphicLayoutEffect(() => {
    const revision = localUnreadJump.current;
    if (revision === null) return;
    localUnreadJump.current = null;
    const timeline = scrollRef.current;
    const target = unreadDividerRef.current;
    if (revision !== activeEntry?.revision || revision !== dismissedUnreadRevision || !timeline || !target) return;
    const offset = target.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
    const top = Math.max(0, timeline.scrollTop + offset - 16);
    const near = timeline.scrollHeight - timeline.clientHeight - top <= TIMELINE_BOTTOM_DISTANCE;
    isNearBottomRef.current = near;
    setIsNearBottom(near);
    programmaticScrollLockUntilRef.current = near ? 0 : Date.now() + 750;
    timeline.scrollTo({
      top,
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }, [activeEntry?.revision, dismissedUnreadRevision]);

  const readAnchorInfo = useMemo(() => {
    if (!activeConv) return null;
    const visibleWindow = messages.filter(isReadAnchor);
    const tail = visibleWindow.at(-1);
    if (!tail) return null;
    // A late commit may have been placed earlier by its display timestamp.
    const anchor = visibleWindow.reduce((latest, message) =>
      (message.creationSeq ?? -1) > (latest.creationSeq ?? -1) ? message : latest, tail);
    const seqAdvances =
      anchor.creationSeq !== undefined && activeConv.lastReadSeq !== undefined
        ? anchor.creationSeq > activeConv.lastReadSeq
        : false;
    const needsAdvance =
      seqAdvances || (activeConv.unreadCount > 0 && anchor.id !== activeConv.lastReadMessageId);
    if (!needsAdvance) return null;
    return {
      conversationId: activeConv.id,
      tailId: tail.id,
      anchorId: anchor.id,
    };
  }, [activeConv, messages]);

  useEffect(() => {
    readCandidateRef.current = readAnchorInfo;
  }, [readAnchorInfo]);

  const needsReadAdvance = Boolean(readAnchorInfo);

  useEffect(() => {
    if (
      !canReadTimeline ||
      !isNearBottom ||
      highlightedMessageId ||
      connectionStatus !== "connected" ||
      !needsReadAdvance ||
      activeEntry?.history !== "ready"
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      const candidate = readCandidateRef.current;
      const timeline = scrollRef.current;
      if (!candidate || !timeline) return;
      const row = timeline.querySelector(`[data-message-id="${CSS.escape(candidate.tailId)}"]`);
      if (
        !isForegroundDocument() ||
        !navigator.onLine ||
        !timeline.clientHeight ||
        timeline.closest('[inert], [aria-hidden="true"]') ||
        !atTimelineBottom(timeline) ||
        !row
      ) {
        return;
      }
      const viewport = timeline.getBoundingClientRect();
      const bounds = row.getBoundingClientRect();
      if (bounds.top < viewport.bottom && bounds.bottom > viewport.top) {
        void markVisibleConversationRead(candidate.conversationId, candidate.anchorId);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [
    activeConversationId,
    activeEntry?.history,
    activeEntry?.revision,
    canReadTimeline,
    connectionStatus,
    highlightedMessageId,
    isNearBottom,
    markVisibleConversationRead,
    needsReadAdvance,
  ]);

  // The keyboard and the composer resize the viewport independently of message content.
  const hasWorkspaceMessages = messages.length > 0;
  useEffect(() => {
    if (
      activeLane !== "workspace" ||
      typeof ResizeObserver === "undefined" ||
      !timelineContentRef.current ||
      !scrollRef.current
    ) {
      return;
    }
    const scrollEl = scrollRef.current;
    const contentEl = timelineContentRef.current;
    const observer = new ResizeObserver(() => {
      if (!scrollEl.clientHeight) return;
      if (isNearBottomRef.current && !useWorkspaceStore.getState().highlightedMessageId) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      } else if (!isNearBottomRef.current && scrollEl.scrollHeight <= scrollEl.clientHeight) {
        isNearBottomRef.current = true;
        setIsNearBottom(true);
      }
    });
    observer.observe(contentEl);
    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [activeLane, activeConversationId, hasWorkspaceMessages]);

  const highlightTarget = highlightedMessageId ? messageMap.get(highlightedMessageId) : undefined;
  const targetAvailable = !!highlightTarget;
  const unreadTargetUnavailable = !!highlightedMessageId && (recalledMessageIds.has(highlightedMessageId) ||
    (!!highlightTarget && !unreadMessage(highlightTarget, currentUser?.id)));
  // Auto-scroll to highlighted message when jumping from Search / Pin / File backlink / Return-Unread
  useEffect(() => {
    if (pendingUnreadJump.current !== historyTarget?.messageId) pendingUnreadJump.current = null;
    if (!chatVisible || !highlightedMessageId || !scrollRef.current) return;
    if (pendingUnreadJump.current && unreadTargetUnavailable) {
      dismissHistoryTarget();
      return;
    }
    if (!targetAvailable && historyTarget?.state !== "loading") {
      dismissHistoryTarget();
      return;
    }
    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(highlightedMessageId)
        : highlightedMessageId.replace(/["\\]/g, "\\$&");
    const el = scrollRef.current.querySelector(`[data-message-id="${escapedId}"]`);
    if (el) {
      programmaticScrollLockUntilRef.current = 0;
      el.scrollIntoView({ behavior: "auto", block: "center" });
      // Centering a visible target can leave scrollTop unchanged and emit no scroll event.
      const near = atTimelineBottom(scrollRef.current);
      isNearBottomRef.current = near;
      setIsNearBottom(near);
      const timer = window.setTimeout(() => {
        clearHighlightedMessage();
      }, 2400);
      return () => window.clearTimeout(timer);
    }
  }, [chatVisible, highlightedMessageId, historyTarget, targetAvailable, clearHighlightedMessage, dismissHistoryTarget, unreadTargetUnavailable]);

  if (activeLane === "p2p") return null;
  if (!activeConv) {
    return (
      <section
        className={cn(
          "flex flex-1 items-center justify-center bg-dl-surface-canvas/35 text-sm text-dl-text-tertiary",
          mobileView === "list" && "max-compact:hidden"
        )}
      >
        请从左侧选择一个对话或「我的收藏」开始交流
      </section>
    );
  }

  const replyTarget = replyToId ? messageMap.get(replyToId) : undefined;
  const broadcastRisk = !editingMsg && unsafeMemberBroadcast(draftEntry, activeConv, currentUser?.id);
  const cancelReplyOrEdit = () => {
    selectedDraftRange.current = undefined;
    if (editingMsg) {
      cancelEdit();
      setCursorPos(normalDraft.length);
    } else {
      const next = changeDraftReply(draftEntry);
      setDraft(activeConv.id, next);
      setCursorPos(next.text.length);
    }
    composerRef.current?.focus();
  };

  const handleWorkspaceFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length === 0) return;
    await uploadWorkspaceFiles(activeConv.id, files);
  };

  const insertMentionForAuthor = (userId: string, label: string) => {
    if (editingMsg) return;
    const next = appendDraftMention(draftEntry, { userId, label });
    setDraft(activeConv.id, next);
    setCursorPos(next.text.length);
    const el = composerRef.current;
    requestAnimationFrame(() => {
      if (el && el === composerRef.current && el.value === next.text) {
        el.focus({ preventScroll: true });
        el.setSelectionRange(next.text.length, next.text.length);
      }
    });
  };

  const commitWorkspaceText = (next: string, cursor: number, chosen?: DraftMention) => {
    setDraft(activeConv.id, editDraftText(draftEntry, next, cursor, chosen, selectedDraftRange.current));
    selectedDraftRange.current = undefined;
    setCursorPos(cursor);
    setDismissedTriggerKey("");
  };

  const applyMentionCandidate = ({ id, displayName, isAll }: { id: string; displayName: string; isAll: boolean }) => {
    if (!mentionAutocomplete) return;
    const { atIndex, endIndex } = mentionAutocomplete;
    // Reuse one existing separator without consuming line breaks or indentation.
    const chosen = { start: atIndex, userId: isAll ? "all" : id, label: displayName };
    insertComposerText(composerRef.current, `@${displayName} `, (text, cursor) => commitWorkspaceText(text, cursor, chosen), {
      start: atIndex,
      end: draft[endIndex] === " " ? endIndex + 1 : endIndex,
    });
    setMentionMenuIdx(0);
  };

  const applySlashCandidate = (command: string) => {
    const clean = command.replace(/^\/+/, "").trim();
    if (!clean || isComposingIme) return;
    insertComposerText(composerRef.current, `/${clean} `, commitWorkspaceText, { start: 0, end: draft.length });
    setSlashMenuIdx(0);
  };

  const scrollToTimelineBottom = () => {
    dismissHistoryTarget();
    programmaticScrollLockUntilRef.current = 0;
    if (scrollRef.current) {
      scrollRef.current.scrollTo?.({
        top: scrollRef.current.scrollHeight,
        behavior: "smooth",
      });
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
    isNearBottomRef.current = true;
    setIsNearBottom(true);
    if (canReadTimeline) recordSeenIncoming(activeEntry?.revision, liveIncomingIds);
  };

  const submitCurrentMessage = async () => {
    if (isComposingIme) return;
    if (editingMsg) {
      await saveEdit();
      return;
    }
    if (broadcastRisk || uploadingWorkspaceFile || (!draft.trim() && pendingAttachments.length === 0)) return;
    const convId = activeConv.id;
    const text = draft;
    const reply = replyToId;
    const attachmentsToSend = pendingAttachments;
    cancelTypingNotice();
    setDraft(convId, "");
    setHugePasteByConv((prev) => ({ ...prev, [convId]: undefined }));
    setCursorPos(0);
    clearPendingAttachments(convId);
    if (activeEntry) {
      setConsumedUnreadRevision(activeEntry.revision);
      setDismissedUnreadRevision(activeEntry.revision);
      recordSeenIncoming(activeEntry.revision, liveIncomingIds);
    }
    await sendWorkspaceMessage(convId, text, reply, attachmentsToSend, draftEntry?.mentions, draftEntry?.explicitMentionsOnly);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitCurrentMessage();
  };

  return (
    <section
      aria-label="共享空间对话"
      onDragEnter={(e) => {
        if (editingMsg || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setIsDraggingFiles(true);
      }}
      onDragOver={(e) => {
        if (editingMsg || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.dataTransfer?.types?.includes("Files")) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) {
          setIsDraggingFiles(false);
        }
      }}
      onDrop={(e) => {
        dragDepthRef.current = 0;
        setIsDraggingFiles(false);
        if (editingMsg) return;
        const files = Array.from(e.dataTransfer?.files || []);
        if (files.length === 0) return;
        e.preventDefault();
        void uploadWorkspaceFiles(activeConv.id, files);
      }}
      className={cn(
        "relative flex flex-1 flex-col min-w-0 min-h-0 h-full bg-dl-surface-canvas/35",
        mobileView === "list" && "max-compact:hidden"
      )}
    >
      {isDraggingFiles && (
        <div className="pointer-events-none absolute inset-3 z-30 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-dl-lane-shared bg-dl-surface-elevated/88 backdrop-blur-md text-dl-lane-shared shadow-lg">
          <Upload className="size-7" strokeWidth={1.9} />
          <div className="text-sm font-semibold">松开鼠标上传图片或文件到「{activeConv.title}」</div>
          <div className="text-xs text-dl-text-secondary">支持单张或多张图片、常见文档与附件</div>
        </div>
      )}

      {/* Header */}
      <header className="dl-glass-chrome flex items-center justify-between gap-2 max-compact:gap-1 border-b border-dl-border-hairline px-5 max-compact:px-1 py-3 max-compact:py-1.5">
        <div className="flex items-center gap-2.5 max-compact:gap-1 min-w-0 flex-1">
          <IconButton
            variant="ghost"
            size="sm"
            className="hidden max-compact:inline-flex shrink-0 max-compact:size-11"
            onClick={() => setMobileView("list")}
            label="返回对话列表"
          >
            <ChevronLeft className="size-4" strokeWidth={2} />
          </IconButton>

          <Button
            type="button"
            variant="ghost"
            onClick={openDetailsInspector}
            className="h-auto max-compact:min-h-11 min-w-0 flex-1 justify-start gap-2.5 max-narrow:gap-2 rounded-xl px-1.5 py-0.5 -mx-1.5 text-left font-normal hover:bg-dl-surface-subtle/50"
          >
            {activeConv.kind === "saved" ? (
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-dl-lane-shared/16 text-dl-lane-shared max-narrow:hidden">
                <Bookmark className="size-[18px]" strokeWidth={1.9} />
              </div>
            ) : (
              <div className="shrink-0 max-narrow:hidden">
                <Avatar
                  name={activeConv.title}
                  src={activeConv.avatarUrl || directPeer?.avatarUrl}
                  emoji={activeConv.avatarEmoji}
                  kind={
                    activeConv.kind === "group"
                      ? "group"
                      : hasBotInConversation
                      ? "bot"
                      : "human"
                  }
                  color={
                    activeConv.kind !== "group" && hasBotInConversation
                      ? directPeer?.avatarColor
                      : undefined
                  }
                  size="md"
                />
              </div>
            )}

            <div className="min-w-0 flex-1">
              <h1 className="truncate text-sm font-semibold tracking-tight text-dl-text-primary">
                {activeConv.title}
              </h1>
              {activeTypingText ? (
                <p
                  data-testid="header-typing-status"
                  role="status" aria-live="polite" aria-atomic="true"
                  className="truncate text-xs font-medium text-dl-lane-shared"
                >
                  {activeTypingText}
                </p>
              ) : activeConv.kind === "group" ? (
                <p className="truncate text-xs text-dl-text-secondary">
                  {activeConv.memberIds.length || 1} 人
                </p>
              ) : typeof directPeer?.botOnline === "boolean" ? (
                <p
                  data-testid="header-bot-online-status"
                  className="flex items-center gap-1.5 truncate text-xs text-dl-text-secondary"
                >
                  <span
                    className={cn(
                      "inline-block size-1.5 shrink-0 rounded-full",
                      directPeer.botOnline ? "bg-emerald-500" : "bg-amber-500/85"
                    )}
                  />
                  <span className="truncate">
                    {directPeer.botOnline
                      ? directPeer.description
                        ? `在线 · ${directPeer.description}`
                        : "智能体在线 · 实时通道"
                      : "监听未连接 · 消息将在上线后处理"}
                  </span>
                </p>
              ) : directPeer?.description ? (
                <p className="truncate text-xs text-dl-text-secondary">
                  {directPeer.description}
                </p>
              ) : null}
            </div>
          </Button>
        </div>

        <div className="flex items-center gap-1.5 max-compact:gap-0 shrink-0">
          {(() => {
            const localTopics = messages
              .filter((m) => !m.recalledAt && (m.threadReplyCount || 0) > 0)
              .map((m) => {
                const lastPreview =
                  m.threadPreviewReplies && m.threadPreviewReplies.length > 0
                    ? m.threadPreviewReplies[m.threadPreviewReplies.length - 1]
                    : undefined;
                return {
                  rootMessageId: m.id,
                  threadTitle: m.threadTitle,
                  rootAuthorName: m.senderName,
                  rootPlainText: m.plainText || "[富媒体消息]",
                  replyCount: m.threadReplyCount || 0,
                  lastRepliedAt: m.threadLastRepliedAt || lastPreview?.createdAt || m.createdAt,
                  lastAuthorName: lastPreview?.authorName || "",
                  lastPlainText: lastPreview?.plainText || "",
                };
              });
            const byRoot = new Map(localTopics.map((t) => [t.rootMessageId, t]));
            for (const rt of remoteThreadsByConv[activeConv.id] || []) {
              if (!byRoot.has(rt.rootMessageId)) {
                byRoot.set(rt.rootMessageId, { ...rt, threadTitle: rt.threadTitle });
              }
            }
            const mergedTopics = Array.from(byRoot.values()).sort(
              (a, b) => Date.parse(b.lastRepliedAt) - Date.parse(a.lastRepliedAt)
            );

            return (
              <Popover
                open={topicsPopoverOpen}
                onOpenChange={(nextOpen) => {
                  setTopicsPopoverOpen(nextOpen);
                  if (nextOpen && !useWorkspaceStore.getState().isPreviewMode) {
                    const convId = activeConv.id;
                    void apiV1
                      .listConversationThreads(convId)
                      .then((res) => {
                        setRemoteThreadsByConv((prev) => ({
                          ...prev,
                          [convId]: res.threads || [],
                        }));
                      })
                      .catch(() => {});
                  }
                }}
              >
                <PopoverTrigger asChild>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label="本会话话题列表"
                    className="gap-1.5 text-xs text-dl-text-secondary hover:text-dl-text-primary relative max-compact:size-11 max-compact:p-0"
                  >
                    <MessageSquareText className="size-4 shrink-0" strokeWidth={1.8} />
                    <span className="max-compact:hidden">话题</span>
                    {mergedTopics.length > 0 && (
                      <span className="rounded-full max-compact:absolute max-compact:top-0 max-compact:right-0 max-compact:bg-dl-lane-shared max-compact:text-dl-on-shared max-compact:px-1 bg-dl-lane-shared/14 px-1.5 py-0.2 text-[10.5px] font-semibold text-dl-lane-shared tabular-nums">
                        {mergedTopics.length}
                      </span>
                    )}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" side="bottom" className="w-80 max-w-[calc(100vw-24px)] p-2">
                  <div className="px-2 py-1.5 flex items-center justify-between border-b border-dl-border-hairline">
                    <span className="text-xs font-semibold text-dl-text-primary">
                      本会话话题讨论 ({mergedTopics.length})
                    </span>
                    <span className="text-[11px] text-dl-text-tertiary">选择话题查看回复</span>
                  </div>
                  {mergedTopics.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-dl-text-tertiary">
                      暂无话题。打开消息菜单，选择「话题回复」即可开始讨论。
                    </div>
                  ) : (
                    <div className="dl-scroll max-h-80 overflow-y-auto divide-y divide-dl-border-hairline/60 pt-1">
                      {mergedTopics.map((topic) => (
                        <Button
                          key={topic.rootMessageId}
                          type="button"
                          variant="ghost"
                          onClick={() => {
                            setTopicsPopoverOpen(false);
                            jumpToMessage(activeConv.id, topic.rootMessageId);
                            openThreadInspector(topic.rootMessageId);
                          }}
                          className="h-auto w-full flex-col items-stretch justify-start rounded-xl px-2.5 py-2 text-left font-normal hover:bg-dl-surface-subtle/80 space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs font-semibold text-dl-text-primary">
                              {topic.threadTitle || `${topic.rootAuthorName}: ${topic.rootPlainText}`}
                            </span>
                            <span className="shrink-0 rounded-full bg-dl-lane-shared/12 px-1.5 py-0.5 text-[10px] font-semibold text-dl-lane-shared tabular-nums">
                              {topic.replyCount} 条回复
                            </span>
                          </div>
                          {topic.lastPlainText && (
                            <div className="truncate text-[11px] text-dl-text-secondary">
                              {topic.lastAuthorName ? `${topic.lastAuthorName}: ` : ""}
                              {topic.lastPlainText}
                            </div>
                          )}
                        </Button>
                      ))}
                    </div>
                  )}
                </PopoverContent>
              </Popover>
            );
          })()}

          <Tooltip content="搜索本会话聊天记录 (Ctrl+F)" side="bottom">
            <IconButton
              size="sm"
              variant="ghost" className="max-compact:size-11"
              aria-label="搜索本会话聊天记录"
              label="搜索本会话聊天记录"
              onClick={() => openSearchInConversation(activeConv.id)}
            >
              <Search className="size-4" strokeWidth={1.85} />
            </IconButton>
          </Tooltip>

          <Tooltip content={activeConv.kind === "group" ? "群聊设置" : "会话详情"} side="bottom">
            <Button
              size="sm"
              variant="ghost"
              aria-label={activeConv.kind === "group" ? "群聊设置" : "会话详情"}
              className="gap-1.5 text-xs text-dl-text-secondary hover:text-dl-text-primary relative max-compact:size-11 max-compact:p-0"
              onClick={openDetailsInspector}
            >
              {activeConv.kind === "group" ? (
                <Settings2 className="size-4 shrink-0" strokeWidth={1.8} />
              ) : (
                <PanelRightOpen className="size-4 shrink-0" strokeWidth={1.75} />
              )}
              <span className="max-compact:hidden">
                {activeConv.kind === "group" ? "群聊设置" : "会话详情"}
              </span>
            </Button>
          </Tooltip>
        </div>
      </header>

      <SearchReturnButton />

      {/* Pinned Message Carousel Banner */}
      {currentPin && (
        <div
          key="pinned-banner"
          className="dl-disclosure bg-surface z-10 flex items-center justify-between gap-2 border-b border-dl-border-hairline px-5 max-compact:px-1.5 py-1.5 max-compact:py-0.5 text-xs"
        >
          <Button
            variant="ghost"
            size="sm"
            className="h-7 max-compact:min-h-11 min-w-0 flex-1 justify-start gap-2 truncate px-1.5 text-left"
            onClick={() => {
              jumpToMessage(activeConv.id, currentPin.id);
              setPinIndex((i) => i + 1);
            }}
          >
            <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-dl-lane-shared">
              <Pin className="size-3.5" strokeWidth={2} />
              置顶
              {pinnedMessages.length > 1
                ? ` ${(pinIndex % pinnedMessages.length) + 1}/${pinnedMessages.length}`
                : ""}
            </span>
            <span className="h-3 w-px shrink-0 bg-dl-border-strong" />
            <span className="truncate text-dl-text-secondary">{currentPin.plainText}</span>
          </Button>
          <IconButton
            variant="ghost"
            size="sm"
            className="size-7 max-compact:size-11"
            onClick={() => void togglePinMessage(activeConv.id, currentPin.id)}
            label="取消置顶此消息"
          >
            <PinOff className="size-3.5" strokeWidth={1.75} />
          </IconButton>
        </div>
      )}

      {/* Message Timeline */}
      <HistoryNotice conversationId={activeConv.id} failed={activeEntry?.history === "failed"}
        reload={() => void loadConversationMessages(activeConv.id)} />
      {chatVisible && activeEntry && returnCount > 0 && !highlightedMessageId && activeEntry.history !== "failed" &&
        (activeEntry.history === "loading" || returnBoundaryId || activeReturnUnread?.missingId) &&
        activeEntry.revision !== dismissedUnreadRevision && (
        <div ref={unreadBarRef} className="flex shrink-0 items-center border-b border-dl-border-hairline bg-dl-lane-shared/8 text-dl-lane-shared">
          <Button type="button" variant="ghost" size="sm" data-testid="return-unread-banner"
            disabled={activeEntry.history !== "ready"}
            onClick={() => {
              if (activeReturnUnread?.missingId) {
                pendingUnreadJump.current = activeReturnUnread.missingId;
                setDismissedUnreadRevision(activeEntry.revision);
                jumpToMessage(activeConv.id, activeReturnUnread.missingId);
                return;
              }
              localUnreadJump.current = activeEntry.revision;
              setDismissedUnreadRevision(activeEntry.revision);
            }}
            className="h-auto min-h-11 min-w-0 flex-1 gap-1.5 rounded-none py-1.5 pl-11 pr-1 text-[13px] font-semibold text-dl-lane-shared tabular-nums whitespace-normal"
            aria-label={`向上查看 ${returnCount} 条新消息${returnWindowDetail ? `，${returnWindowDetail}` : ""}`}>
            <ArrowUp className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{returnCount} 条新消息{returnWindowDetail ? ` · ${returnWindowDetail}` : ""}</span>
          </Button>
          <IconButton variant="ghost" size="sm" label="关闭新消息提示" className="min-h-11 min-w-11 rounded-full"
            onClick={() => dismissUnreadBar(activeEntry.revision)}><X className="size-4" /></IconButton>
        </div>
      )}
      <div
        ref={scrollRef}
        data-testid="workspace-timeline-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = atTimelineBottom(el);
          if (Date.now() >= programmaticScrollLockUntilRef.current || !near) {
            isNearBottomRef.current = near;
            setIsNearBottom(near);
            if (near && canReadTimeline) recordSeenIncoming(activeEntry?.revision, liveIncomingIds);
          }
          if (
            el.scrollTop < 120 && !highlightedMessageId &&
            hasMoreBeforeByConv[activeConv.id] !== false &&
            !loadingOlderByConv[activeConv.id] &&
            messages.length >= 20
          ) {
            const anchor = el.querySelector<HTMLElement>("[data-message-id]");
            const top = anchor?.offsetTop ?? 0;
            void loadOlderMessages(activeConv.id).then((added) => {
              if (added > 0 && anchor) requestAnimationFrame(() => {
                if (scrollRef.current === el && el.contains(anchor) && !isNearBottomRef.current) {
                  el.scrollTop += anchor.offsetTop - top;
                }
              });
            });
          }
        }}
        className="dl-scroll flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-5 max-compact:px-2 py-4"
      >
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-dl-text-tertiary">
            {activeEntry?.history === "loading" ? "正在同步近期消息…" : activeEntry?.history === "failed" ? null : "还没有消息，发一句打个招呼吧。"}
          </div>
        ) : (
          <div ref={timelineContentRef} className="min-w-0">
            {messages.map((msg, idx) => {
            const isOwn = msg.senderId === currentUser?.id;
            const isHighlighted = highlightedMessageId === msg.id;
            const prevMsg = messages[idx - 1];
            const nextMsg = messages[idx + 1];
            const showDateDivider =
              !prevMsg || !isSameLocalCalendarDay(prevMsg.createdAt, msg.createdAt);
            const dateDividerLabel = showDateDivider ? formatDateDividerLabel(msg.createdAt) : "";
            const startsUnread = msg.id === unreadBoundaryId;
            const gap = gaps.get(msg.id);
            const gapControl = gap && <HistoryGap key={gap} conversationId={activeConv.id} after={gap} />;
            const groupedWithPrev = continuations.has(msg.id);
            const groupedWithNext = !!nextMsg && continuations.has(nextMsg.id);

            if (msg.recalledAt) {
              const recalledDraft = isOwn ? recalledDrafts[msg.id] : undefined;
              return (
                <React.Fragment key={msg.id}>
                  {gapControl}
                  {dateDividerLabel && (
                    <div
                      data-testid="timeline-date-divider"
                      className="my-3 flex justify-center select-none"
                    >
                      <span className="bg-surface rounded-full border border-dl-border-hairline px-3 py-0.5 text-[11px] font-medium text-dl-text-tertiary">
                        {dateDividerLabel}
                      </span>
                    </div>
                  )}
                  <div
                    data-message-id={msg.id}
                    data-testid="recalled-message-pill"
                    className="my-2.5 flex items-center justify-center"
                  >
                    <div className="inline-flex flex-wrap items-center justify-center gap-1.5 rounded-full bg-dl-surface-subtle/75 px-3 py-1 text-[11px] text-dl-text-tertiary">
                      <span>
                        {isOwn ? "你撤回了一条消息" : `${msg.senderName} 撤回了一条消息`}
                      </span>
                      {recalledDraft && !editingMsg && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-5 rounded-full px-1.5 py-0 text-[11px] font-semibold text-dl-lane-shared hover:bg-dl-lane-shared/12"
                          onClick={() => {
                            if (normalDraft || replyToId || pendingAttachments.length || uploadingWorkspaceFile) {
                              useEmoteStore.getState().showToast("请先处理输入框中的草稿");
                              composerRef.current?.focus();
                              return;
                            }
                            setDraft(activeConv.id, {
                              text: recalledDraft.text,
                              replyToMessageId: recalledDraft.replyToId,
                              mentions: recalledDraft.mentions,
                              explicitMentionsOnly: true,
                            });
                            selectedDraftRange.current = undefined;
                            setCursorPos(recalledDraft.text.length);
                            composerRef.current?.focus();
                          }}
                        >
                          重新编辑
                        </Button>
                      )}
                    </div>
                  </div>
                </React.Fragment>
              );
            }

            if (msg.kind === "system") {
              return (
                <React.Fragment key={msg.id}>
                  {gapControl}
                  {dateDividerLabel && (
                    <div
                      data-testid="timeline-date-divider"
                      className="my-3 flex justify-center select-none"
                    >
                      <span className="bg-surface rounded-full border border-dl-border-hairline px-3 py-0.5 text-[11px] font-medium text-dl-text-tertiary">
                        {dateDividerLabel}
                      </span>
                    </div>
                  )}
                  <div
                    data-message-id={msg.id}
                    className="my-2.5 flex items-center justify-center"
                  >
                    <span className="rounded-full bg-dl-surface-subtle/75 px-3 py-1 text-[11px] text-dl-text-tertiary">
                      {msg.plainText}
                    </span>
                  </div>
                </React.Fragment>
              );
            }

            const repliedMsg = msg.replyToId ? messageMap.get(msg.replyToId) : undefined;
            const isPinned = activeConv.pinnedMessageIds.includes(msg.id);
            const isDelivered = msg.status !== "failed" && msg.status !== "sending";
            const favoritableSource = isDelivered ? extractFavoritableSource(msg) : null;
            const isEditableTextMsg = isDelivered && isOwn && !editingMsg && canEditMessageBody(msg);
            const senderMember = members[msg.senderId];
            const senderAvatarSrc = senderMember?.avatarUrl || msg.senderAvatarUrl;
            const senderAvatarKind =
              msg.kind === "bot" ||
              senderMember?.role === "bot" ||
              msg.senderId.startsWith("usr_bot_") ||
              msg.senderId.startsWith("usr_system_")
                ? "bot"
                : "human";

            const triggerFavoriteSticker = () => {
              if (!favoritableSource) return;
              void useEmoteStore
                .getState()
                .favoriteFromMessage(
                  { messageId: msg.id, ...favoritableSource },
                  undefined,
                  isPreviewMode
                );
            };

            const triggerStartReply = () => {
              if (editingMsg || !isDelivered) return;
              const recipient = useEmoteStore.getState().settings.replyAutoMention && !isOwn
                ? { userId: msg.senderId, label: msg.senderName } : undefined;
              const next = changeDraftReply(draftEntry, msg.id, recipient, activeConv, members, currentUser?.id);
              setDraft(activeConv.id, next);
              setCursorPos(next.text.length);
              composerRef.current?.focus();
            };

            const canSetSenderRemark =
              !isOwn &&
              senderAvatarKind === "human" &&
              Boolean(msg.senderId) &&
              !msg.senderId.startsWith("usr_system_");

            const triggerOpenSenderRemark = () => {
              if (!canSetSenderRemark) return;
              setRemarkModalTarget({
                userId: msg.senderId,
                displayName: msg.senderName,
                originalNickname: senderMember?.nickname || senderMember?.handle,
              });
              setRemarkModalDraft(senderMember?.remark || "");
            };

            const msgOverride = messageOverrides[msg.id];
            const isJumboSticker = isJumboStickerMessage(msg);
            const hasVisibleText =
              Boolean(msg.blocks && msg.blocks.length > 0) ||
              Boolean(
                msg.plainText &&
                  (!msg.attachments?.length ||
                    !/^(?:\[文件\]\s*)+$/.test(msg.plainText.trim()))
              );
            const allInlineImages =
              Boolean(msg.attachments?.length) &&
              msg.attachments!.every(
                (att) => canPreviewWorkspaceImage(att.mimeType, att.url)
              );
            const isImageOnlyMsg =
              !hasVisibleText && !msg.replyToId && allInlineImages;
            const isLongForCollapse =
              !isJumboSticker &&
              !isEmotePackShareOnlyMessage(msg) &&
              analyzeLongMessage(msg.plainText || "").isLong;

            const isCurrentlyCollapsed =
              msgOverride === "collapsed" ||
              (msgOverride !== "expanded" &&
                ((isJumboSticker && collapseStickersByDefault) ||
                  (isImageOnlyMsg && collapseImagesByDefault) ||
                  (isLongForCollapse && collapseLongMessagesByDefault)));

            const triggerStartEdit = () => {
              selectedDraftRange.current = undefined;
              setCursorPos(startEdit(msg) ?? null);
              composerRef.current?.focus();
            };

            const canForward = canForwardMessage(msg);
            const triggerOpenForward = () => startSelection(msg, false);

            const receiptStatus = msg.status || "sent";
            const mediaReceipt = isOwn && !msg.card && isImageOnlyMsg && !isCurrentlyCollapsed;

            return (
              <React.Fragment key={msg.id}>
                {gapControl}
                {dateDividerLabel && (
                  <div
                    data-testid="timeline-date-divider"
                    className="my-3 flex justify-center select-none"
                  >
                    <span className="bg-surface rounded-full border border-dl-border-hairline px-3 py-0.5 text-[11px] font-medium text-dl-text-tertiary">
                      {dateDividerLabel}
                    </span>
                  </div>
                )}

                {startsUnread && (
                  <div ref={unreadDividerRef} role="separator" data-testid="timeline-unread-divider"
                    aria-label={unreadBoundaryLabel}
                    aria-description={unreadBoundaryCount ? `${activeReturnUnread?.exact ? "" : "当前可回看 "}${unreadBoundaryCount} 条新消息` : undefined}
                    className="my-3 flex items-center gap-2 text-xs font-medium text-dl-lane-shared">
                    <span className="h-px flex-1 bg-dl-lane-shared/25" aria-hidden="true" />
                    <span>{unreadBoundaryLabel}{unreadBoundaryCount ? ` · ${unreadBoundaryCount} 条` : ""}</span>
                    <span className="h-px flex-1 bg-dl-lane-shared/25" aria-hidden="true" />
                  </div>
                )}

                <div
                  data-message-id={msg.id}
                  aria-current={isHighlighted ? "location" : undefined}
                  className={cn(
                    "relative flex min-w-0 flex-col rounded-2xl px-1.5 max-compact:px-1 py-0.5 transition-colors",
                    selectMode ? "min-h-11 pl-9 max-compact:pl-9" : "group",
                    idx === 0 && !dateDividerLabel ? "mt-0" : groupedWithPrev ? "mt-0.5" : "mt-4",
                    isOwn ? "items-end" : "items-start",
                    selectMode && canForward && "cursor-pointer",
                    selectMode && selectedMsgIds.includes(msg.id) && "bg-dl-lane-shared/10 ring-1 ring-dl-lane-shared/35",
                  )}
                >
                  {selectMode && canForward && (
                    <Button
                      variant="ghost"
                      aria-label={`选择消息，${msg.senderName}，${new Date(msg.createdAt).toLocaleTimeString()}`}
                      aria-pressed={selectedMsgIds.includes(msg.id)}
                      className="absolute inset-0 z-10 h-full w-full rounded-2xl p-0 hover:bg-dl-lane-shared/5 active:scale-100"
                      onClick={() => toggleSelected(msg.id)}
                    >
                      <span aria-hidden="true" className={cn(
                        "absolute left-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full border-2",
                        selectedMsgIds.includes(msg.id)
                          ? "border-dl-lane-shared bg-dl-lane-shared text-dl-on-shared"
                          : "border-dl-text-tertiary"
                      )}>
                        {selectedMsgIds.includes(msg.id) && <Check className="size-3" strokeWidth={3} />}
                      </span>
                    </Button>
                  )}
                  <div className="contents" inert={selectMode}>
                  {(() => {
                    const createdAt = Date.parse(msg.createdAt);
                    const timeStr = Number.isFinite(createdAt) ? messageClock.format(createdAt) : "";
                    const renderReceiptBadge = (lightOnMedia = false) =>
                      isOwn ? (
                        <span
                          data-receipt-status={receiptStatus}
                          role="img"
                          aria-label={{ sending: "发送中", failed: "发送失败", read: "已读", sent: "已发送" }[receiptStatus]}
                          className={cn(
                            "inline-flex shrink-0 items-center",
                            lightOnMedia ? "text-white" : "text-dl-text-tertiary"
                          )}
                        >
                          {receiptStatus === "sending" ? (
                            <Clock className="size-3" strokeWidth={2} />
                          ) : receiptStatus === "failed" ? (
                            <AlertCircle
                              className={cn(
                                "size-3",
                                lightOnMedia ? "text-red-300" : "text-dl-danger"
                              )}
                              strokeWidth={2}
                            />
                          ) : receiptStatus === "read" ? (
                            <CheckCheck
                              className={cn(
                                "size-3.5",
                                !lightOnMedia && "text-dl-lane-shared"
                              )}
                              strokeWidth={2}
                            />
                          ) : (
                            <Check className="size-3" strokeWidth={2} />
                          )}
                        </span>
                      ) : null;

                    return (
                      <>
                        <div
                          className={cn(
                            "flex min-w-0 items-end gap-2 max-w-[min(74%,680px)] max-compact:max-w-full max-compact:gap-1",
                            isOwn && "flex-row-reverse"
                          )}
                        >
                          {!isOwn &&
                            (!groupedWithPrev ? (
                              <div className="w-8 shrink-0 self-start pt-0.5 flex justify-center">
                                {msg.senderId ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    aria-label={`查看 ${msg.senderName} 名片`}
                                    className="h-auto w-auto max-compact:size-11 max-compact:shrink-0 max-compact:-mx-1.5 rounded-full p-0 hover:bg-transparent hover:opacity-90"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openProfileModal(msg.senderId);
                                    }}
                                  >
                                    <Avatar
                                      name={msg.senderName}
                                      src={senderAvatarSrc}
                                      kind={senderAvatarKind}
                                      color={senderMember?.avatarColor}
                                      size="sm"
                                    />
                                  </Button>
                                ) : (
                                  <Avatar
                                    name={msg.senderName}
                                    src={senderAvatarSrc}
                                    kind={senderAvatarKind}
                                    color={senderMember?.avatarColor}
                                    size="sm"
                                  />
                                )}
                              </div>
                            ) : (
                              <div
                                className="flex w-8 shrink-0 items-center justify-center self-center text-[11px] tabular-nums text-dl-text-tertiary select-none"
                              >
                                <time dateTime={msg.createdAt} className={cn(
                                  continuations.get(msg.id) === "same-minute" && !isHighlighted && !selectMode &&
                                    "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                                )}>{timeStr}</time>
                              </div>
                            ))}

                          <ContextMenu>
                            <ContextMenuTrigger asChild>
                              <div
                                className={cn(
                                  "flex min-w-0 max-w-full flex-col",
                                  isOwn ? "items-end" : "items-start"
                                )}
                              >
                                {!isOwn && !groupedWithPrev && (
                                  <div className="mb-0.5 flex min-w-0 max-w-full items-center gap-1 max-compact:-mt-1.5 px-0.5">
                                    {editingMsg ? (
                                      <span className="flex h-5 min-w-0 max-w-[240px] items-center px-1 text-[13px] font-semibold text-dl-text-secondary max-compact:h-11">
                                        <span className="truncate">{msg.senderName}</span>
                                      </span>
                                    ) : <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      data-testid="sender-mention-trigger"
                                      aria-label={`提及 ${msg.senderName}`}
                                      onClick={() => insertMentionForAuthor(msg.senderId, msg.senderName)}
                                      className="group/author relative h-5 max-compact:h-11 max-compact:min-w-11 min-w-0 max-w-[240px] gap-1 rounded-md px-1 py-0 text-[13px] font-semibold text-dl-text-secondary hover:bg-dl-lane-shared/10 hover:text-dl-lane-shared"
                                    >
                                      <span className="truncate">{msg.senderName}</span>
                                      <AtSign aria-hidden="true" className="size-3 max-compact:size-3.5 max-compact:opacity-100 opacity-0 transition-opacity group-hover/author:opacity-100 group-focus-visible/author:opacity-100" />
                                    </Button>}
                                    <time dateTime={msg.createdAt} className="shrink-0 text-[11px] tabular-nums text-dl-text-tertiary select-none">
                                      {timeStr}
                                    </time>
                                  </div>
                                )}

                                {msg.forwarded && !msg.recalledAt && (
                                  <span className="mb-1 inline-flex items-center gap-1 px-0.5 text-xs text-dl-text-tertiary select-none">
                                    <Forward aria-hidden="true" className="size-3.5" />转发消息
                                  </span>
                                )}

                                <div
                                  className={cn(
                                    "flex min-w-0 max-w-full items-end gap-1.5",
                                    isHighlighted && "[&>:first-child]:outline-2 [&>:first-child]:outline-offset-2 [&>:first-child]:outline-dl-lane-shared",
                                    (msg.cardReferences?.length || isOwn) && "flex-col gap-1"
                                  )}
                                >
                                  {Boolean(msg.cardReferences?.length) && (
                                    <div className="min-w-0 max-w-full space-y-2">
                                      {msg.cardReferences?.map((reference) => <WorkspaceCardView key={reference.cardId} reference={reference} />)}
                                    </div>
                                  )}
                                  {msg.cardReferences?.length && !msg.blocks?.length && !msg.attachments?.length ? null : msg.card ? (
                                    <div className="min-w-0 max-w-full overflow-hidden">
                                      <DualLaneCardKit card={msg.card} onAction={triggerCardAction} />
                                    </div>
                                  ) : (
                                    (() => {
                                      const isPackShareOnly = isEmotePackShareOnlyMessage(msg);

                                      if (isJumboSticker || isPackShareOnly) {
                                        return (
                                          <div
                                            className={cn(
                                              "flex min-w-0 max-w-full flex-col",
                                              isOwn ? "items-end" : "items-start"
                                            )}
                                          >
                                            <MessageRichContent msg={msg} jumbo={isJumboSticker} />
                                          </div>
                                        );
                                      }

                                      const isImagesCollapsed =
                                        collapseImagesByDefault && msgOverride !== "expanded";

                                      if (msgOverride === "collapsed" && !isImageOnlyMsg) {
                                        return (
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="ghost"
                                            data-testid="collapsed-message-pill"
                                            onClick={() => setMessageOverride(msg.id, "expanded")}
                                            className="bg-surface h-7 gap-1.5 rounded-full border border-dl-border-hairline px-3 text-xs font-medium text-dl-text-secondary hover:text-dl-text-primary"
                                          >
                                            <Eye
                                              className="size-3.5 text-dl-lane-shared"
                                              strokeWidth={1.9}
                                            />
                                            <span>[已在本机折叠 · 点击展开]</span>
                                          </Button>
                                        );
                                      }

                                      if (isImageOnlyMsg && msg.attachments) {
                                        if (isImagesCollapsed || msgOverride === "collapsed") {
                                          return (
                                            <Button
                                              type="button"
                                              size="sm"
                                              variant="ghost"
                                              data-testid="collapsed-image-pill"
                                              onClick={() => setMessageOverride(msg.id, "expanded")}
                                              className="bg-surface h-7 gap-1.5 rounded-full border border-dl-border-hairline px-3 text-xs font-medium text-dl-text-secondary hover:text-dl-text-primary"
                                            >
                                              <ImageIcon
                                                className="size-3.5 text-dl-lane-shared"
                                                strokeWidth={1.9}
                                              />
                                              <span>
                                                {msg.attachments.length > 1
                                                  ? `[图片 ×${msg.attachments.length} · 点击展开]`
                                                  : "[图片 · 点击展开]"}
                                              </span>
                                            </Button>
                                          );
                                        }
                                        return (
                                          <div
                                            data-frameless-image="true"
                                            className={cn(
                                              "flex min-w-0 max-w-full flex-col gap-1.5",
                                              isOwn ? "items-end" : "items-start"
                                            )}
                                          >
                                            {msg.attachments.map((att, attIdx) => {
                                              const isLastImage = attIdx === msg.attachments!.length - 1;
                                              return (
                                                <div
                                                  key={att.id}
                                                  className="relative inline-block max-w-full overflow-hidden rounded-2xl ring-1 ring-black/8 dark:ring-white/10 shadow-xs"
                                                >
                                                  <Button
                                                    type="button"
                                                    variant="ghost"
                                                    className="h-auto w-full overflow-hidden rounded-2xl p-0"
                                                    disabled={!isDelivered}
                                                    aria-label={`预览图片 ${att.fileName}`}
                                                    onClick={() =>
                                                      openLightbox(
                                                        msg.attachments!.map((a) => ({
                                                          ...a,
                                                          conversationId: activeConv.id,
                                                          sourceMessageId: msg.id,
                                                          threadRootId: msg.threadRootId,
                                                        })),
                                                        attIdx
                                                      )
                                                    }
                                                  >
                                                    <img
                                                      src={att.url}
                                                      alt={att.fileName}
                                                      className="max-h-72 max-w-full rounded-2xl object-contain"
                                                    />
                                                  </Button>
                                                  {isLastImage && mediaReceipt && (
                                                    <div className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full bg-black/65 backdrop-blur-md px-2 py-0.5 text-[11px] font-medium tabular-nums text-white shadow-xs select-none">
                                                      {(msg.editedAt || msg.editedLocally) && <span>已编辑</span>}
                                                      <time dateTime={msg.createdAt}>{timeStr}</time>
                                                      {renderReceiptBadge(true)}
                                                    </div>
                                                  )}
                                                </div>
                                              );
                                            })}
                                          </div>
                                        );
                                      }

                                      return (
                                        <div
                                          className={cn(
                                            "max-w-full min-w-0 overflow-hidden rounded-[18px] px-3.5 py-2 text-[15px] leading-[1.55] shadow-2xs transition-colors [overflow-wrap:anywhere] break-words",
                                            isOwn
                                              ? cn(
                                                  "bg-dl-lane-shared text-dl-on-shared",
                                                  groupedWithPrev && "rounded-tr-[6px]",
                                                  !groupedWithNext && "rounded-br-[6px]"
                                                )
                                              : cn(
                                                  "bg-surface border border-dl-border-hairline text-dl-text-primary",
                                                  groupedWithPrev && "rounded-tl-[6px]",
                                                  !groupedWithNext && "rounded-bl-[6px]"
                                                )
                                          )}
                                        >
                                          {msg.replyToId && (
                                            <Button
                                              variant="ghost"
                                              type="button"
                                              onClick={() => jumpToMessage(activeConv.id, msg.replyToId!)}
                                              className="group/quote h-auto border-0 font-normal whitespace-normal text-inherit max-compact:min-h-11 mb-1.5 -mx-1 flex w-full max-w-full min-w-0 items-stretch gap-2 overflow-hidden rounded-md px-1 py-0.5 text-left cursor-pointer select-none transition-colors hover:bg-dl-text-primary/[0.06] focus-visible:outline-2 focus-visible:outline-current"
                                            >
                                              <span aria-hidden="true" className={cn(
                                                "my-0.5 w-0.5 shrink-0 rounded-full transition-colors",
                                                isOwn ? "bg-current/60 group-hover/quote:bg-current" : "bg-dl-lane-shared/65 group-hover/quote:bg-dl-lane-shared"
                                              )} />
                                              <span className={cn(
                                                "min-w-0 flex-1 self-center text-[13px] leading-[1.45] [overflow-wrap:anywhere]",
                                                !isOwn && "text-dl-text-secondary"
                                              )}>
                                                <span className={cn("mb-0.5 block truncate text-xs font-semibold", !isOwn && "text-dl-text-primary")}>
                                                  {repliedMsg ? `回复 ${repliedMsg.senderName}` : "引用消息"}
                                                </span>
                                                <span className="line-clamp-2 text-balance">
                                                  {repliedMsg
                                                    ? repliedMsg.plainText || "[媒体消息]"
                                                    : "原消息已不在当前窗口"}
                                                </span>
                                              </span>
                                            </Button>
                                          )}

                                          {hasVisibleText && (
                                            <div className="min-w-0 max-w-full">
                                              <MessageRichContent msg={msg} />
                                              {!isOwn && msg.editedAt && (
                                                <span
                                                  className={cn(
                                                    "mt-0.5 inline-block text-xs select-none",
                                                    !isOwn && "text-dl-text-tertiary"
                                                  )}
                                                >
                                                  已编辑
                                                </span>
                                              )}
                                            </div>
                                          )}

                                          {msg.attachments && msg.attachments.length > 0 && (
                                            <div
                                              className={cn(
                                                "flex min-w-0 max-w-full flex-col gap-1.5",
                                                hasVisibleText && "mt-2"
                                              )}
                                            >
                                              {msg.attachments.map((att, attIdx) => {
                                                const dlHref = att.downloadUrl || att.url;
                                                const isSafeImg =
                                                  canPreviewWorkspaceImage(att.mimeType, att.url);
                                                return (
                                                  <div key={att.id} className="min-w-0 max-w-full">
                                                    {isSafeImg ? (
                                                      isImagesCollapsed ? (
                                                        <Button
                                                          type="button"
                                                          size="sm"
                                                          variant="ghost"
                                                          data-testid="collapsed-inline-image-pill"
                                                          onClick={() =>
                                                            setMessageOverride(msg.id, "expanded")
                                                          }
                                                          className="bg-surface h-7 gap-1.5 rounded-full border border-current/20 px-3 text-xs font-medium"
                                                        >
                                                          <ImageIcon
                                                            className="size-3.5"
                                                            strokeWidth={1.9}
                                                          />
                                                          <span>[图片 · 点击展开]</span>
                                                        </Button>
                                                      ) : (
                                                        <Button
                                                          type="button"
                                                          variant="ghost"
                                                          className="h-auto w-full overflow-hidden rounded-xl p-0"
                                                          disabled={!isDelivered}
                                                          aria-label={`预览图片 ${att.fileName}`}
                                                          onClick={() =>
                                                            openLightbox(
                                                              msg.attachments!.map((a) => ({
                                                                ...a,
                                                                conversationId: activeConv.id,
                                                                sourceMessageId: msg.id,
                                                                threadRootId: msg.threadRootId,
                                                              })),
                                                              attIdx
                                                            )
                                                          }
                                                        >
                                                          <img
                                                            src={att.url}
                                                            alt={att.fileName}
                                                            className="max-h-60 max-w-full rounded-xl object-contain"
                                                          />
                                                        </Button>
                                                      )
                                                    ) : (
                                                      <div
                                                        className={cn(
                                                          "flex max-w-full min-w-0 items-center justify-between gap-1.5 max-compact:gap-0 max-compact:px-1 rounded-xl border px-2 py-1 text-xs",
                                                          isOwn
                                                            ? "border-current/20 bg-dl-text-primary/[0.08] text-dl-on-shared"
                                                            : "border-dl-border-hairline bg-dl-surface-subtle/60 text-dl-text-primary"
                                                        )}
                                                      >
                                                        <Button
                                                          type="button"
                                                          variant="ghost"
                                                          size="sm"
                                                          disabled={!isDelivered}
                                                          aria-label={`查看附件 ${att.fileName}`}
                                                          className={cn(
                                                            "h-auto max-compact:min-h-11 max-compact:gap-1.5 min-w-0 flex-1 justify-start gap-2 px-1 py-0.5 text-left text-[13px]",
                                                            isOwn && "text-dl-on-shared hover:bg-dl-text-primary/[0.08] hover:text-dl-on-shared"
                                                          )}
                                                          onClick={() =>
                                                            openFileInspector({
                                                              ...att,
                                                              conversationId: activeConv.id,
                                                              sourceMessageId: msg.id,
                                                              threadRootId: msg.threadRootId,
                                                            })
                                                          }
                                                        >
                                                          <FileText
                                                            className="size-4 shrink-0 opacity-85"
                                                            strokeWidth={1.8}
                                                          />
                                                          <div className="min-w-0 flex-1">
                                                            <div className="line-clamp-2 whitespace-normal font-medium [overflow-wrap:anywhere]">
                                                              {att.fileName}
                                                            </div>
                                                            <div className="text-xs font-normal tabular-nums">
                                                              {formatAttachmentSize(att.byteSize)}
                                                            </div>
                                                          </div>
                                                        </Button>
                                                        {dlHref && (
                                                          <IconButton
                                                            type="button"
                                                            size="sm"
                                                            variant="ghost"
                                                            className={cn(
                                                              "size-7 max-compact:size-11 shrink-0 rounded-lg",
                                                              isOwn && "text-dl-on-shared hover:bg-dl-text-primary/[0.12] hover:text-dl-on-shared"
                                                            )}
                                                            label={`下载 ${att.fileName}`}
                                                            onClick={() =>
                                                              triggerBrowserDownload(dlHref, att.fileName)
                                                            }
                                                          >
                                                            <Download
                                                              className="size-3.5"
                                                              strokeWidth={2}
                                                            />
                                                          </IconButton>
                                                        )}
                                                      </div>
                                                    )}
                                                  </div>
                                                );
                                              })}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()
                                  )}

                                  {isOwn && !mediaReceipt && (
                                    <div className="mr-0.5 flex shrink-0 items-center gap-1 self-end text-dl-text-tertiary select-none">
                                        {(msg.editedAt || msg.editedLocally) && <span className="mr-1 text-xs">已编辑</span>}
                                      <time dateTime={msg.createdAt} className="text-[11px] tabular-nums">{timeStr}</time>
                                      {renderReceiptBadge()}
                                    </div>
                                  )}
                                </div>

                          {/* Channel-forwarded thread reply backlink */}
                          {msg.threadRootId && !msg.recalledAt && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => openThreadInspector(msg.threadRootId!)}
                              className="mt-1 h-6 max-compact:min-h-11 inline-flex items-center gap-1 rounded-full bg-dl-lane-shared/10 px-2.5 py-0.5 text-[11px] font-medium text-dl-lane-shared hover:bg-dl-lane-shared/18"
                            >
                              <MessageSquareText className="size-3 shrink-0" strokeWidth={2} />
                              <span>源自话题讨论 · 查看话题</span>
                              <ChevronRight className="size-3 shrink-0" strokeWidth={2} />
                            </Button>
                          )}

                          {/* Reactions Row */}
                          {Object.keys(msg.reactions).length > 0 && (
                            <div className="mt-1.5 flex flex-wrap items-center gap-1 px-0.5">
                              {Object.entries(msg.reactions).map(([emoji, info]) => {
                                const reactorNames = (info.users || [])
                                  .map((uid) => members[uid]?.displayName || (uid === currentUser?.id ? "我" : uid))
                                  .filter(Boolean);
                                const tooltipText =
                                  reactorNames.length > 0
                                    ? `${reactorNames.join("、")} 回应了此表情`
                                    : `${info.count} 人回应了此表情`;
                                return (
                                  <Tooltip key={emoji} content={tooltipText} side="top">
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => void toggleReaction(activeConv.id, msg.id, emoji)}
                                      className={cn(
                                        "h-6 max-compact:min-h-11 max-compact:min-w-11 gap-1 rounded-full border px-2 text-[11px] tabular-nums",
                                        info.reactedByMe
                                          ? "border-dl-lane-shared/40 bg-dl-lane-shared/14 text-dl-lane-shared font-semibold"
                                          : "border-dl-border-hairline bg-dl-surface-subtle/75 text-dl-text-secondary"
                                      )}
                                    >
                                      <ReactionKeyDisplay emoteKey={emoji} />
                                      <span>{info.count}</span>
                                    </Button>
                                  </Tooltip>
                                );
                              })}
                            </div>
                          )}

                          {/* Feishu-Style Inline Topic Summary & Preview Card */}
                          {(msg.threadReplyCount || 0) > 0 && !msg.recalledAt && (
                            <Button
                              type="button"
                              variant="ghost"
                              data-testid="feishu-inline-topic-card"
                              onClick={() => openThreadInspector(msg.id)}
                              className={cn(
                                "mt-1.5 flex h-auto w-fit min-w-[210px] max-compact:min-w-[min(196px,100%)] max-compact:max-w-full max-compact:min-h-11 max-w-[min(420px,80vw)] flex-col items-stretch gap-1 rounded-xl border border-dl-lane-shared/25 bg-dl-surface-subtle/85 px-3 py-2 text-left font-normal hover:border-dl-lane-shared/45 hover:bg-dl-lane-shared/[0.06]"
                              )}
                            >
                              {(msg.threadPreviewReplies || []).length > 0 && (
                                <div className="space-y-0.5 border-l-2 border-dl-lane-shared/45 pl-2">
                                  {(msg.threadPreviewReplies || []).slice(-3).map((rep) => (
                                    <div
                                      key={rep.id}
                                      className="truncate text-[11.5px] leading-snug text-dl-text-secondary"
                                    >
                                      <span className="font-medium text-dl-text-primary">
                                        {rep.authorName}:{" "}
                                      </span>
                                      <span>{rep.plainText}</span>
                                    </div>
                                  ))}
                                </div>
                              )}
                              <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-dl-lane-shared">
                                <span className="inline-flex items-center gap-1 tabular-nums">
                                  <MessageSquareText className="size-3 shrink-0" strokeWidth={2} />
                                  <span>{msg.threadReplyCount} 条话题回复</span>
                                  {msg.threadTitle && (
                                    <span className="max-w-[160px] truncate text-dl-text-secondary font-normal">
                                      · {msg.threadTitle}
                                    </span>
                                  )}
                                </span>
                                <span className="inline-flex items-center gap-0.5 text-[10.5px] opacity-85 shrink-0">
                                  <span>参与讨论</span>
                                  <ChevronRight className="size-3" strokeWidth={2} />
                                </span>
                              </div>
                            </Button>
                          )}
                        </div>
                      </ContextMenuTrigger>

                      <ContextMenuContent
                        onQuickReaction={(emoji) => {
                          useRecentEmojisStore.getState().recordEmoji(emoji);
                          void toggleReaction(activeConv.id, msg.id, emoji);
                        }}
                      >
                        <ContextMenuItem
                          icon={<Reply className="size-4" strokeWidth={1.85} />}
                          disabled={Boolean(editingMsg) || !isDelivered}
                          onSelect={triggerStartReply}
                        >
                          引用回复
                        </ContextMenuItem>
                        <ContextMenuItem
                          icon={<MessageSquareText className="size-4" strokeWidth={1.85} />}
                          onSelect={() => openThreadInspector(msg.threadRootId || msg.id)}
                        >
                          展开话题讨论
                        </ContextMenuItem>
                        {msg.plainText && (
                          <ContextMenuItem
                            icon={<Copy className="size-4" strokeWidth={1.85} />}
                            onSelect={() => void copyMessagePlainText(msg.plainText)}
                          >
                            复制消息内容
                          </ContextMenuItem>
                        )}
                        <ContextMenuItem
                          icon={
                            isCurrentlyCollapsed ? (
                              <Eye className="size-4" strokeWidth={1.85} />
                            ) : (
                              <EyeOff className="size-4" strokeWidth={1.85} />
                            )
                          }
                          onSelect={() => toggleMessageCollapse(msg.id, isCurrentlyCollapsed)}
                        >
                          {isCurrentlyCollapsed ? "展开内容" : "在本机折叠此消息"}
                        </ContextMenuItem>
                        <ContextMenuItem
                          icon={<CheckSquare className="size-4" strokeWidth={1.85} />}
                          disabled={!canForward}
                          onSelect={() => startSelection(msg, true)}
                        >
                          多选转发
                        </ContextMenuItem>
                        {canSetSenderRemark && (
                          <ContextMenuItem
                            icon={<UserCheck className="size-4" strokeWidth={1.85} />}
                            onSelect={triggerOpenSenderRemark}
                          >
                            设置成员备注…
                          </ContextMenuItem>
                        )}
                        {favoritableSource && (
                          <ContextMenuItem
                            icon={<Heart className="size-4" strokeWidth={1.85} />}
                            onSelect={triggerFavoriteSticker}
                          >
                            收藏贴纸
                          </ContextMenuItem>
                        )}
                        {isEditableTextMsg && (
                          <ContextMenuItem
                            icon={<Pencil className="size-4" strokeWidth={1.85} />}
                            onSelect={triggerStartEdit}
                          >
                            编辑消息
                          </ContextMenuItem>
                        )}
                        {isOwn && isDelivered && !msg.recalledAt && (
                          <ContextMenuItem
                            icon={<RotateCcw className="size-4" strokeWidth={1.85} />}
                            onSelect={() => void recallWorkspaceMessage(activeConv.id, msg.id)}
                          >
                            撤回消息
                          </ContextMenuItem>
                        )}
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          icon={<Forward className="size-4" strokeWidth={1.85} />}
                          disabled={!canForward}
                          onSelect={triggerOpenForward}
                        >
                          转发消息
                        </ContextMenuItem>
                        <ContextMenuItem
                          icon={
                            isPinned ? (
                              <PinOff className="size-4" strokeWidth={1.85} />
                            ) : (
                              <Pin className="size-4" strokeWidth={1.85} />
                            )
                          }
                          onSelect={() => void togglePinMessage(activeConv.id, msg.id)}
                        >
                          {isPinned ? "取消置顶" : "置顶到对话顶部"}
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>

                    {/* Touch layouts keep only the menu trigger beside the bubble. */}
                    <div
                      className={compactViewport ? "relative flex size-11 shrink-0 self-center" : cn(
                        "bg-surface shadow-sm mb-0.5 flex shrink-0 items-center gap-0.5 self-center rounded-full border border-dl-border-hairline px-1 py-0.5",
                        "opacity-0 pointer-events-none transition-opacity duration-150",
                        "group-hover:opacity-100 group-hover:pointer-events-auto",
                        "focus-within:opacity-100 focus-within:pointer-events-auto"
                      )}
                    >
                      <Popover
                        open={openReactionPickerMsgId === msg.id}
                        onOpenChange={(open) => setOpenReactionPickerMsgId(open ? msg.id : null)}
                      >
                        {compactViewport ? (
                          <PopoverAnchor className="pointer-events-none absolute inset-0" aria-hidden="true" />
                        ) : (
                          <PopoverTrigger asChild>
                            <IconButton size="sm" variant="ghost" className="size-6 rounded-full" label="添加表情回应">
                              <Smile className="size-3.5" strokeWidth={1.85} />
                            </IconButton>
                          </PopoverTrigger>
                        )}
                        <PopoverContent
                          side="top"
                          align={isOwn ? "end" : "start"}
                          aria-label="添加表情回应"
                          className="max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-24px)] overflow-y-auto p-1.5"
                          onEscapeKeyDown={() => {
                            if (compactViewport) document.getElementById(`message-actions-${msg.id}`)?.focus();
                          }}
                        >
                          <ReactionPickerPopoverContent
                            packsOnly={compactViewport}
                            onSelectReaction={(key) => {
                              setOpenReactionPickerMsgId(null);
                              void toggleReaction(activeConv.id, msg.id, key);
                            }}
                          />
                        </PopoverContent>
                      </Popover>

                      <IconButton
                        size="sm"
                        variant="ghost"
                        className="size-6 max-compact:hidden rounded-full"
                        label="引用回复"
                        disabled={Boolean(editingMsg) || !isDelivered}
                        onClick={triggerStartReply}
                      >
                        <Reply className="size-3.5" strokeWidth={1.85} />
                      </IconButton>

                      <IconButton
                        size="sm"
                        variant="ghost"
                        className="size-6 max-compact:hidden rounded-full"
                        label="话题回复"
                        onClick={() => openThreadInspector(msg.threadRootId || msg.id)}
                      >
                        <MessageSquareText className="size-3.5" strokeWidth={1.85} />
                      </IconButton>

                      {favoritableSource && (
                        <IconButton
                          size="sm"
                          variant="ghost"
                          className="size-6 max-compact:hidden rounded-full hover:text-dl-danger"
                          label="收藏贴纸"
                          onClick={triggerFavoriteSticker}
                        >
                          <Heart className="size-3.5" strokeWidth={1.85} />
                        </IconButton>
                      )}

                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <IconButton
                            size="sm"
                            variant="ghost"
                            className="size-6 max-compact:size-11 rounded-full"
                            id={`message-actions-${msg.id}`}
                            label="更多消息操作"
                          >
                            <MoreHorizontal className="size-3.5 max-compact:size-4" strokeWidth={1.9} />
                          </IconButton>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align={isOwn ? "end" : "start"}
                          onCloseAutoFocus={() => {
                            // Open after the menu releases its focus trap.
                            if (reactionAfterMenuRef.current !== msg.id) return;
                            reactionAfterMenuRef.current = null;
                            setOpenReactionPickerMsgId(msg.id);
                          }}
                          onQuickReaction={(emoji) => {
                            useRecentEmojisStore.getState().recordEmoji(emoji);
                            void toggleReaction(activeConv.id, msg.id, emoji);
                          }}
                        >
                          {compactViewport && (
                            <DropdownMenuItem
                              icon={<Smile className="size-4" strokeWidth={1.85} />}
                              disabled={!isDelivered || Boolean(msg.recalledAt)}
                              onSelect={() => { reactionAfterMenuRef.current = msg.id; }}
                            >
                              更多表情回应
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem
                            icon={<Reply className="size-4" strokeWidth={1.85} />}
                            disabled={Boolean(editingMsg) || !isDelivered}
                            onSelect={triggerStartReply}
                          >
                            引用回复
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            icon={<MessageSquareText className="size-4" strokeWidth={1.85} />}
                            onSelect={() => openThreadInspector(msg.threadRootId || msg.id)}
                          >
                            展开话题讨论
                          </DropdownMenuItem>
                          {msg.plainText && (
                            <DropdownMenuItem
                              icon={<Copy className="size-4" strokeWidth={1.85} />}
                              onSelect={() => void copyMessagePlainText(msg.plainText)}
                            >
                              复制消息内容
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem
                            icon={
                              isCurrentlyCollapsed ? (
                                <Eye className="size-4" strokeWidth={1.85} />
                              ) : (
                                <EyeOff className="size-4" strokeWidth={1.85} />
                              )
                            }
                            onSelect={() => toggleMessageCollapse(msg.id, isCurrentlyCollapsed)}
                          >
                            {isCurrentlyCollapsed ? "展开内容" : "在本机折叠此消息"}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            icon={<CheckSquare className="size-4" strokeWidth={1.85} />}
                            disabled={!canForward}
                            onSelect={() => startSelection(msg, true)}
                          >
                            多选转发
                          </DropdownMenuItem>
                          {canSetSenderRemark && (
                            <DropdownMenuItem
                              icon={<UserCheck className="size-4" strokeWidth={1.85} />}
                              onSelect={triggerOpenSenderRemark}
                            >
                              设置成员备注…
                            </DropdownMenuItem>
                          )}
                          {favoritableSource && (
                            <DropdownMenuItem
                              icon={<Heart className="size-4" strokeWidth={1.85} />}
                              onSelect={triggerFavoriteSticker}
                            >
                              收藏贴纸
                            </DropdownMenuItem>
                          )}
                          {isEditableTextMsg && (
                            <DropdownMenuItem
                              icon={<Pencil className="size-4" strokeWidth={1.85} />}
                              onSelect={triggerStartEdit}
                            >
                              编辑消息
                            </DropdownMenuItem>
                          )}
                          {isOwn && isDelivered && !msg.recalledAt && (
                            <DropdownMenuItem
                              icon={<RotateCcw className="size-4" strokeWidth={1.85} />}
                              onSelect={() => void recallWorkspaceMessage(activeConv.id, msg.id)}
                            >
                              撤回消息
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            icon={<Forward className="size-4" strokeWidth={1.85} />}
                            disabled={!canForward}
                            onSelect={triggerOpenForward}
                          >
                            转发消息
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            icon={
                              isPinned ? (
                                <PinOff className="size-4" strokeWidth={1.85} />
                              ) : (
                                <Pin className="size-4" strokeWidth={1.85} />
                              )
                            }
                            onSelect={() => void togglePinMessage(activeConv.id, msg.id)}
                          >
                            {isPinned ? "取消置顶" : "置顶到对话顶部"}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                        </div>
                      </>
                    );
                  })()}
                  {isOwn && receiptStatus === "failed" && msg.clientMessageId && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="gap-1 text-xs text-dl-danger max-compact:min-h-11"
                      onClick={(event) => {
                        event.stopPropagation();
                        void retryWorkspaceMessage(activeConv.id, msg.id);
                      }}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      发送失败，重试
                    </Button>
                  )}
                  </div>
                </div>
              </React.Fragment>
            );
          })}
          </div>
        )}
      </div>

      {/* Floating Multi-line Vibrancy Composer */}
      <div hidden={selectMode} className="relative px-5 max-compact:px-3 max-narrow:px-2.5 pb-4 max-narrow:pb-3 pt-1.5 space-y-1.5">
        {!isNearBottom && messages.length > 0 && (
          <div className="pointer-events-none absolute right-6 -top-10 z-20 flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="scroll-to-bottom-btn"
              onClick={scrollToTimelineBottom}
              className="pointer-events-auto dl-glass-elevated h-8 max-compact:min-h-11 gap-1.5 rounded-full border border-dl-border-hairline px-3 text-xs shadow-md"
            >
              <ArrowDown className="size-3.5 text-dl-lane-shared" strokeWidth={2} />
              <span>回到底部</span>
              {unreadBelowCount > 0 && (
                <span className="inline-flex min-w-4 items-center justify-center rounded-full bg-dl-lane-shared px-1 text-[10px] font-bold text-dl-on-shared">
                  {unreadBelowCount > 99 ? "99+" : unreadBelowCount}
                </span>
              )}
            </Button>
          </div>
        )}

        {(editError || broadcastRisk) && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-1 px-3 py-1.5 text-xs text-dl-danger">
            <span>{editConflict && reviewFailed ? "无法获取最新原文。修改已保留，请重试。" : editError || BROADCAST_WARNING}</span>
            {editConflict && (
              <Button type="button" variant="ghost" size="sm" busy={checkingEdit} onClick={() => void reviewEdit()}>
                核对原文
              </Button>
            )}
          </div>
        )}
        {!editingMsg && workspaceUploadError && (
          <div role="alert" className="rounded-xl border border-dl-danger/30 bg-dl-danger/10 px-3 py-1.5 text-xs text-dl-danger">
            {workspaceUploadError}
          </div>
        )}

        {mentionAutocomplete && (
          <div
            data-testid="mention-autocomplete-popover"
            id="workspace-mention-options"
            ref={mentionListRef}
            role="listbox"
            aria-label="选择要提及的成员"
            className="dl-glass-elevated max-h-56 overflow-y-auto rounded-2xl border border-dl-border-hairline p-1.5 shadow-lg space-y-0.5"
          >
            <div className="px-2 py-1 text-[11px] font-semibold text-dl-text-tertiary">
              提及会话成员
            </div>
            {mentionAutocomplete.items.map((item, itemIdx) => {
              const selected =
                itemIdx === mentionMenuIdx % Math.max(1, mentionAutocomplete.items.length);
              return (
                <Button
                  key={item.id}
                  data-autocomplete-index={itemIdx}
                  id={`workspace-mention-option-${itemIdx}`}
                  tabIndex={-1}
                  role="option"
                  aria-selected={selected}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => applyMentionCandidate(item)}
                  className={cn(
                    "h-auto w-full justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs",
                    selected && "bg-dl-lane-shared/12 text-dl-lane-shared"
                  )}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    {item.isAll ? (
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-dl-lane-shared/15 text-dl-lane-shared">
                        <AtSign className="size-3.5" strokeWidth={2} />
                      </span>
                    ) : (
                      <Avatar
                        name={item.displayName}
                        src={item.avatarUrl}
                        kind={item.isBot ? "bot" : "human"}
                        color={item.avatarColor}
                        size="sm"
                      />
                    )}
                    <span className="truncate font-semibold text-dl-text-primary">
                      {item.displayName}
                    </span>
                    {item.isBot && (
                      <span className="rounded-full bg-dl-lane-shared/14 px-1.5 py-0.5 text-[10px] font-semibold text-dl-lane-shared">
                        BOT
                      </span>
                    )}
                  </span>
                  {item.subtitle && (
                    <span className="truncate max-w-[180px] text-[11px] text-dl-text-tertiary">
                      {item.subtitle}
                    </span>
                  )}
                </Button>
              );
            })}
          </div>
        )}

        {!mentionAutocomplete && slashAutocomplete && (
          <div
            data-testid="slash-autocomplete-popover"
            id="workspace-slash-options"
            ref={slashListRef}
            role="listbox"
            aria-label="选择机器人指令"
            className="dl-glass-elevated max-h-52 overflow-y-auto rounded-2xl border border-dl-border-hairline p-1.5 shadow-lg space-y-0.5"
          >
            <div className="px-2 py-1 text-[11px] font-semibold text-dl-text-tertiary">
              机器人快捷指令
            </div>
            {slashAutocomplete.items.map((cmd, cmdIdx) => {
              const selected =
                cmdIdx === slashMenuIdx % Math.max(1, slashAutocomplete.items.length);
              return (
                <Button
                  key={`${cmd.botId || "bot"}:${cmd.command}`}
                  data-autocomplete-index={cmdIdx}
                  id={`workspace-slash-option-${cmdIdx}`}
                  role="option"
                  aria-selected={selected}
                  tabIndex={-1}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => applySlashCandidate(cmd.command)}
                  className={cn(
                    "h-auto w-full justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs",
                    selected && "bg-dl-lane-shared/12 text-dl-lane-shared"
                  )}
                >
                  <span className="font-mono font-semibold text-dl-lane-shared">
                    /{cmd.command}
                  </span>
                  <span className="truncate text-[11px] text-dl-text-tertiary">
                    {cmd.botName ? `${cmd.botName} · ` : ""}
                    {cmd.description}
                  </span>
                </Button>
              );
            })}
          </div>
        )}

        {(replyToId || editingMsg) && (
          <div
            key="composer-context-bar"
            className="dl-disclosure bg-surface flex min-w-0 max-w-full items-center justify-between gap-2.5 overflow-hidden rounded-xl border border-dl-border-hairline px-3 py-1.5 text-xs"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
              {editingMsg ? (
                <Pencil className="size-3.5 shrink-0 text-dl-lane-shared" strokeWidth={1.9} />
              ) : (
                <Reply className="size-3.5 shrink-0 text-dl-text-tertiary" strokeWidth={1.9} />
              )}
              <span
                aria-hidden="true"
                className="h-3.5 w-[2px] shrink-0 rounded-full bg-dl-text-tertiary/40"
              />
              <div className="min-w-0 flex-1 truncate text-[12.5px] leading-snug text-dl-text-tertiary">
                <span className="font-medium text-dl-text-secondary">
                  {editingMsg ? "编辑消息：" : `回复 ${replyTarget?.senderName || "成员"}：`}
                </span>
                <span>
                  {editingMsg?.attachments?.length
                    ? `保留 ${editingMsg.attachments.length} 个附件`
                    : (editingMsg?.plainText || replyTarget?.plainText || (replyTarget ? "[媒体消息]" : "原消息尚未加载"))}
                </span>
              </div>
            </div>
            <IconButton
              size="sm"
              variant="ghost"
              className="size-6 rounded-full shrink-0 max-compact:size-11"
              label="取消回复或编辑"
              onClick={cancelReplyOrEdit}
            >
              <X className="size-3.5" strokeWidth={1.9} />
            </IconButton>
          </div>
        )}

        {!editingMsg && pendingAttachments.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-dl-border-hairline bg-dl-surface-subtle/60 px-2.5 py-1.5">
            {pendingAttachments.map((att) => {
              const isThumb = canPreviewWorkspaceImage(att.mimeType, att.url);
              return (
                <div
                  key={att.id}
                  data-testid="pending-attachment-chip"
                  className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-dl-border-hairline bg-dl-surface-elevated/90 px-2 py-1 text-xs text-dl-text-primary"
                >
                  {isThumb ? (
                    <img
                      src={att.url}
                      alt={att.fileName}
                      className="size-7 shrink-0 rounded-md object-cover"
                    />
                  ) : (
                    <FileText
                      className="size-3.5 shrink-0 text-dl-lane-shared"
                      strokeWidth={1.85}
                    />
                  )}
                  <span className="truncate max-w-[150px] font-medium">{att.fileName}</span>
                  <span className="shrink-0 text-[10px] text-dl-text-tertiary">
                    {formatAttachmentSize(att.byteSize)}
                  </span>
                  <IconButton
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="size-5 rounded-full shrink-0 max-compact:size-11"
                    label={`移除待发附件 ${att.fileName}`}
                    onClick={() => removePendingAttachment(activeConv.id, att)}
                  >
                    <X className="size-3" strokeWidth={2} />
                  </IconButton>
                </div>
              );
            })}
          </div>
        )}

        {!editingMsg && hugePasteByConv[activeConv.id] && (
          <div
            data-testid="huge-paste-prompt-bar"
            className="dl-glass-elevated flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dl-lane-shared/35 bg-dl-lane-shared/8 px-3 py-2 text-xs"
          >
            <div className="flex items-center gap-2 min-w-0">
              <FileText className="size-4 shrink-0 text-dl-lane-shared" strokeWidth={1.9} />
              <span className="text-dl-text-primary">
                检测到粘贴超长文本（
                {hugePasteByConv[activeConv.id]!.text.length.toLocaleString()} 字符），一键转为 .txt
                附件发送避免刷屏
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                type="button"
                size="sm"
                variant="primary"
                busy={uploadingWorkspaceFile}
                className="h-7 gap-1 px-2.5 text-xs"
                onClick={async () => {
                  const convId = activeConv.id;
                  const entry = hugePasteByConv[convId];
                  if (!entry) return;
                  const stamp = new Date()
                    .toISOString()
                    .replace(/[:.]/g, "-")
                    .slice(0, 19);
                  const txtFile = new File([entry.text], `snippet-${stamp}.txt`, {
                    type: "text/plain",
                  });
                  if (!await uploadWorkspaceFiles(convId, [txtFile])) return;
                  const latest = useWorkspaceStore.getState();
                  const current = latest.drafts[convId];
                  if (latest.sessionEpoch !== sessionEpoch || !latest.conversations[convId] || !current) return;
                  setHugePasteByConv((prev) => prev[convId] === entry ? { ...prev, [convId]: undefined } : prev);
                  // Only remove the original pasted range. The user may have continued
                  // typing or switched conversations while the attachment uploaded.
                  if (!current.text.startsWith(entry.text, entry.offset)) return;
                  const next = current.text.slice(0, entry.offset) + entry.replaced +
                    current.text.slice(entry.offset + entry.text.length);
                  setDraft(convId, editDraftText(current, next, entry.offset + entry.replaced.length));
                  if (latest.activeConversationId === convId) setCursorPos(next.length);
                }}
              >
                转为 .txt 附件发送
              </Button>
              <IconButton
                type="button"
                size="sm"
                variant="ghost"
                className="size-6 rounded-full"
                label="保留为普通文本"
                onClick={() =>
                  setHugePasteByConv((prev) => ({ ...prev, [activeConv.id]: undefined }))
                }
              >
                <X className="size-3.5" strokeWidth={1.9} />
              </IconButton>
            </div>
          </div>
        )}

        <form
          key={composerKey}
          onSubmit={handleSubmit}
          className="dl-glass-pill flex items-end gap-1.5 max-compact:gap-0.5 rounded-2xl border border-dl-border-hairline px-2.5 max-compact:px-1 py-2 max-compact:py-1 transition-shadow focus-within:border-dl-lane-shared/45"
        >
          <input
            ref={wsFileInputRef}
            type="file"
            multiple
            className="hidden"
            aria-label="选择共享空间上传文件"
            onChange={(e) => void handleWorkspaceFileSelect(e)}
          />

          {!editingMsg && hasBotInConversation && (
            <Popover>
              <PopoverTrigger asChild>
                <IconButton
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="rounded-xl shrink-0 max-compact:size-11"
                  label="Slash 快捷指令与动作"
                >
                  <Slash className="size-4" strokeWidth={1.85} />
                </IconButton>
              </PopoverTrigger>
              <PopoverContent side="top" align="start">
                <div className="w-60 space-y-1 p-0.5">
                  <div className="px-2 py-1 text-[11px] font-semibold text-dl-text-tertiary">
                    机器人 Slash 指令
                  </div>
                  {effectiveSlashCommands.map((cmd) => (
                    <Button
                      key={`${cmd.botId || "bot"}:${cmd.command}`}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="w-full justify-between gap-2 text-xs"
                      onClick={() => applySlashCandidate(cmd.command)}
                    >
                      <span className="font-mono text-dl-lane-shared">/{cmd.command}</span>
                      <span className="truncate text-dl-text-tertiary">
                        {cmd.botName ? `${cmd.botName} · ` : ""}
                        {cmd.description}
                      </span>
                    </Button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          )}

          {!editingMsg && (
            <>
              <IconButton
                type="button"
                size="sm"
                variant="ghost"
                className="rounded-xl shrink-0 text-dl-text-secondary hover:text-dl-lane-shared max-compact:size-11"
                disabled={uploadingWorkspaceFile}
                label="上传文件附件"
                onClick={() => wsFileInputRef.current?.click()}
              >
                <Paperclip className="size-4" strokeWidth={1.85} />
              </IconButton>

              <EmoteStickerPopover
                lane="workspace"
                conversationId={activeConv.id}
                replyToId={replyToId}
                disabled={isComposingIme}
                onInsertText={(text) => {
                  if (isComposingIme) return;
                  insertComposerText(composerRef.current, text, commitWorkspaceText);
                }}
              />
            </>
          )}

          <div className="relative flex min-w-0 flex-1 items-center">
            {!draft && !isComposingIme && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 right-0 flex items-center truncate text-sm max-compact:text-base/5 text-dl-text-tertiary select-none"
              >
                {editingMsg ? "编辑消息…" : compactViewport ? "输入消息…" : `发送消息到 ${activeConv.title}…`}
              </span>
            )}
            <textarea
              ref={composerRef}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={Boolean(mentionAutocomplete || slashAutocomplete)}
              aria-controls={mentionAutocomplete ? "workspace-mention-options" : slashAutocomplete ? "workspace-slash-options" : undefined}
              aria-activedescendant={mentionAutocomplete ? `workspace-mention-option-${mentionMenuIdx % mentionAutocomplete.items.length}` : slashAutocomplete ? `workspace-slash-option-${slashMenuIdx % slashAutocomplete.items.length}` : undefined}
              rows={1}
              value={draft}
              aria-label={editingMsg ? "编辑消息" : `发送消息到 ${activeConv.title}`}
              onCompositionStart={() => setIsComposingIme(true)}
              onCompositionEnd={() => setIsComposingIme(false)}
              onSelect={(e) => {
                const { selectionStart, selectionEnd } = e.currentTarget;
                selectedDraftRange.current = selectionStart === selectionEnd ? undefined : { start: selectionStart, end: selectionEnd };
                const next = selectionStart === selectionEnd ? selectionStart : 0;
                if (next !== cursorPos) setDismissedTriggerKey("");
                setCursorPos(next);
              }}
            onPaste={(e) => {
              if (editingMsg) return;
              const files = Array.from(e.clipboardData?.files || []);
              if (files.length > 0) {
                e.preventDefault();
                void uploadWorkspaceFiles(activeConv.id, files);
                return;
              }
              const pastedText = (e.clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n");
              if (pastedText.length > HUGE_PASTE_CHAR_THRESHOLD) {
                const { selectionStart, selectionEnd } = e.currentTarget;
                const replaced = draft.slice(selectionStart, selectionEnd);
                setHugePasteByConv((prev) => ({
                  ...prev,
                  [activeConv.id]: { text: pastedText, offset: selectionStart, replaced },
                }));
              }
            }}
            onChange={(e) => {
              const val = e.target.value;
              setMentionMenuIdx(0);
              setSlashMenuIdx(0);
              if (editingMsg) {
                setEditText(val, e.currentTarget.selectionStart, selectedDraftRange.current);
                selectedDraftRange.current = undefined;
                return;
              }
              const paste = hugePasteByConv[activeConv.id];
              if (paste && !val.startsWith(paste.text, paste.offset)) {
                setHugePasteByConv((prev) => ({ ...prev, [activeConv.id]: undefined }));
              }
              commitWorkspaceText(val, e.target.selectionStart ?? val.length);
              if (val.trim()) scheduleTyping(activeConv.id, activeConv.kind);
              else cancelTypingNotice();
            }}
            onKeyDown={(e) => {
              if (isComposingIme || e.nativeEvent.isComposing || isImeCompositionEnter(e.nativeEvent)) return;

              if (mentionAutocomplete && mentionAutocomplete.items.length > 0) {
                const count = mentionAutocomplete.items.length;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionMenuIdx((i) => (i + 1) % count);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionMenuIdx((i) => (i - 1 + count) % count);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const chosen = mentionAutocomplete.items[mentionMenuIdx % count];
                  if (chosen) applyMentionCandidate(chosen);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDismissedTriggerKey(mentionAutocomplete.triggerKey);
                  return;
                }
              }

              if (slashAutocomplete && slashAutocomplete.items.length > 0) {
                const count = slashAutocomplete.items.length;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashMenuIdx((i) => (i + 1) % count);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashMenuIdx((i) => (i - 1 + count) % count);
                  return;
                }
                if (e.key === "Tab") {
                  e.preventDefault();
                  const chosen = slashAutocomplete.items[slashMenuIdx % count];
                  if (chosen) applySlashCandidate(chosen.command);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setDismissedTriggerKey(slashAutocomplete.triggerKey);
                  return;
                }
              }

              if (e.key === "Escape" && (editingMsg || replyToId)) {
                e.preventDefault();
                cancelReplyOrEdit();
                return;
              }

              if (
                e.key === "ArrowUp" &&
                !draft &&
                !editingMsg &&
                pendingAttachments.length === 0
              ) {
                const lastEditable = [...messages]
                  .reverse()
                  .find(
                    (m) =>
                      m.senderId === currentUser?.id &&
                      m.status !== "failed" &&
                      m.status !== "sending" &&
                      !m.recalledAt &&
                      canEditMessageBody(m)
                  );
                if (lastEditable) {
                  e.preventDefault();
                  selectedDraftRange.current = undefined;
                  setCursorPos(startEdit(lastEditable) ?? null);
                  return;
                }
              }

              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submitCurrentMessage();
              }
            }}
            placeholder={editingMsg ? "编辑消息…" : `发送消息到 ${activeConv.title}…`}
            className="dl-scroll max-h-[132px] min-h-[24px] max-compact:min-h-11 max-compact:py-3 max-compact:text-base/5 min-w-0 flex-1 resize-none bg-transparent py-1 text-sm leading-5 text-dl-text-primary placeholder:text-transparent placeholder:whitespace-nowrap focus:outline-none"
          />
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden wide:inline-flex items-center gap-1 text-[10px] text-dl-text-tertiary select-none">
              <kbd className="dl-kbd">Shift</kbd>
              <span>+</span>
              <kbd className="dl-kbd">↵</kbd>
              <span>换行</span>
            </span>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              busy={editingMsg ? savingEdit : uploadingWorkspaceFile}
              disabled={
                editingMsg
                  ? editConflict || editUnchanged || !draft.trim()
                  : broadcastRisk || (!draft.trim() && pendingAttachments.length === 0)
              }
              aria-label={editingMsg ? "保存" : "发送"}
              className="h-8 max-compact:size-11 gap-1.5 rounded-xl px-3 max-compact:p-0"
            >
              {editingMsg ? <Check className="size-4 shrink-0" /> : <SendHorizontal className="size-3.5 shrink-0" strokeWidth={2} />}
              <span className="max-compact:hidden">{editingMsg ? "保存" : "发送"}</span>
            </Button>
          </div>
        </form>
      </div>

      {/* Multi-Select Action Bar */}
      {selectMode && (
        <div className="border-t border-dl-border-hairline bg-dl-surface-raised/90 px-4 py-2.5 flex items-center justify-between gap-3 max-narrow:px-2 max-narrow:gap-1">
          <span role="status" className="text-xs font-medium text-dl-text-primary tabular-nums">
            已选择 {selectedMsgIds.length} 条消息
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-compact:min-h-11"
              onClick={cancelSelection}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={selectedMsgIds.length === 0}
              className="gap-1.5 max-compact:min-h-11"
              onClick={chooseRecipient}
            >
              <Forward className="size-3.5" />
              逐条转发 ({selectedMsgIds.length})
            </Button>
          </div>
        </div>
      )}

      {forward?.sourceId === activeConv.id && (
        <ForwardMessageDialog messageIds={forward.ids} onClose={closeRecipient} />
      )}

      <Dialog open={review !== undefined} onOpenChange={(open) => { if (!open) closeReview(false); }}>
        <DialogContent size="sm">
          <DialogHeader className="shrink-0 [@media(max-height:440px)]:py-2.5">
            <DialogTitle>核对原文</DialogTitle>
            <DialogDescription>继续编辑后，点保存才会更新消息。</DialogDescription>
          </DialogHeader>
          <div
            role="region"
            aria-label="两个版本的内容"
            tabIndex={0}
            className="dl-scroll min-h-0 space-y-4 overflow-y-auto overscroll-contain px-6 py-4 text-sm max-narrow:px-4 [@media(max-height:440px)]:space-y-2 [@media(max-height:440px)]:py-2"
          >
            <div>
              <h3 className="mb-1.5 text-[13px] font-medium text-dl-text-secondary">最新原文</h3>
              <p className="select-text whitespace-pre-wrap rounded-xl bg-dl-surface-subtle p-3 leading-relaxed [overflow-wrap:anywhere] [@media(max-height:440px)]:py-2 [@media(max-height:440px)]:leading-5">
                {review}
              </p>
            </div>
            <div>
              <h3 className="mb-1.5 text-[13px] font-medium text-dl-text-secondary">你的修改</h3>
              <p className="select-text whitespace-pre-wrap rounded-xl bg-dl-lane-shared/10 p-3 leading-relaxed [overflow-wrap:anywhere] [@media(max-height:440px)]:py-2 [@media(max-height:440px)]:leading-5">
                {editText}
              </p>
            </div>
          </div>
          <DialogFooter className="shrink-0 flex-wrap max-narrow:px-4">
            <Button type="button" className="max-compact:min-h-11" variant="ghost" onClick={() => closeReview(false)}>返回</Button>
            <Button type="button" className="max-compact:min-h-11" variant="primary" onClick={() => closeReview(true)}>保留修改继续编辑</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Private Member Remark Dialog (A3) */}
      <Dialog
        open={Boolean(remarkModalTarget)}
        onOpenChange={(open) => {
          if (!open) setRemarkModalTarget(null);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>设置成员备注（仅自己可见）</DialogTitle>
            <DialogDescription>
              {remarkModalTarget?.originalNickname
                ? `原昵称：${remarkModalTarget.originalNickname} · 留空保存将恢复对方原昵称`
                : "仅在你自己的会话列表与消息流中显示"}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!remarkModalTarget) return;
              setSavingRemarkModal(true);
              try {
                await setMemberRemark(remarkModalTarget.userId, remarkModalDraft);
                useEmoteStore
                  .getState()
                  .showToast(remarkModalDraft.trim() ? "成员备注已保存" : "已清除成员备注");
                setRemarkModalTarget(null);
              } catch (err) {
                useEmoteStore
                  .getState()
                  .showToast(err instanceof Error ? err.message : "设置备注失败");
              } finally {
                setSavingRemarkModal(false);
              }
            }}
            className="space-y-3.5 p-6 max-narrow:p-4 pt-4"
          >
            <Input
              value={remarkModalDraft}
              onChange={(e) => setRemarkModalDraft(e.target.value)}
              placeholder="输入备注名（留空清除备注）"
              aria-label="成员备注名"
              maxLength={32}
            />
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={savingRemarkModal || !remarkModalDraft.trim()}
                onClick={() => setRemarkModalDraft("")}
              >
                清空
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={savingRemarkModal}
                  onClick={() => setRemarkModalTarget(null)}
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  busy={savingRemarkModal}
                >
                  保存备注
                </Button>
              </div>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
