import { PrivateRoomAction } from "./PrivateRoomAction";
import {
  conversationFilters, conversationKinds, conversationRows, latestAttachmentCount, type ConversationFilter, type ConversationKindFilter,
} from "@/entities/workspace/conversation-list";
import React, { useMemo, useRef, useState } from "react";
import {
  AtSign,
  Bell,
  BellOff,
  Search,
  X,
  Check,
  LogOut,
  Pin,
  PinOff,
  Paperclip,
  Plus,
  Settings2,
  ShieldCheck,
} from "lucide-react";
import { useLaneStore } from "@/entities/lane/store";
import {
  formatConversationPreviewText,
  useWorkspaceStore,
  type V1Conversation,
  type V1User,
} from "@/entities/workspace/store";
import type { ConversationNotificationLevel } from "@/shared/lib/api-v1";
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
  DialogHeader,
  DialogTitle,
  IconButton,
  Input,
  SegmentedControl,
  Select,
} from "@/shared/ui";
import { cn } from "@/shared/lib/cn";

const GROUP_EMOJI_PRESETS = ["🚀", "💡", "🎨", "🛠️", "📌", "⚡", "🌿", "🎯"];

export const SIDEBAR_WIDTH_STORAGE_KEY = "dl_sidebar_width_v1";
const MIN_SIDEBAR_WIDTH = 240;
const MAX_SIDEBAR_WIDTH = 420;
const DEFAULT_SIDEBAR_WIDTH = 288;

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

function loadStoredSidebarWidth(): number {
  if (typeof window === "undefined") return DEFAULT_SIDEBAR_WIDTH;
  try {
    const raw = window.localStorage?.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    return clampSidebarWidth(Number(raw));
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function saveStoredSidebarWidth(width: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage?.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Ignore storage quota errors
  }
}

function formatShortTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfMsgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((startOfToday - startOfMsgDay) / 86_400_000);
    if (diffDays === 0) {
      return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
    }
    if (diffDays === 1) {
      return "昨天";
    }
    if (d.getFullYear() === now.getFullYear()) {
      return `${d.getMonth() + 1}/${d.getDate()}`;
    }
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  } catch {
    return "";
  }
}

function AttachmentPreview({ conv, text }: { conv: V1Conversation; text: string }) {
  const count = useWorkspaceStore((state) => latestAttachmentCount(conv, state.messagesByConv[conv.id]?.at(-1)));
  const suffix = "[文件]".repeat(count);
  if (!count || !text.endsWith(suffix)) return text;
  const caption = text.slice(0, -suffix.length).trimEnd();
  return (
    <span className="flex min-w-0 items-center gap-1">
      {caption && <span className="min-w-0 truncate">{caption}</span>}
      <span className="inline-flex shrink-0 items-center gap-0.5">
        <Paperclip aria-hidden="true" className="size-3" />{count} 个附件
      </span>
    </span>
  );
}

export function buildSidebarMessagePreview(
  conv: V1Conversation,
  currentUserId: string | undefined,
  members: Record<string, V1User>
): string {
  const formatted = formatConversationPreviewText(conv.lastMessageText);
  if (!formatted) return "暂无消息";
  if (formatted === "消息已撤回" || formatted.endsWith("撤回了一条消息")) {
    return formatted;
  }

  if (conv.kind === "group") {
    const senderId = conv.lastMessageSenderId;
    if (senderId && !senderId.startsWith("usr_system_")) {
      const senderLabel =
        currentUserId && senderId === currentUserId
          ? "我"
          : members[senderId]?.displayName || conv.lastMessageSenderName || "";
      if (senderLabel) {
        return `${senderLabel}: ${formatted}`;
      }
    } else if (conv.lastMessageSenderName) {
      return `${conv.lastMessageSenderName}: ${formatted}`;
    }
    return formatted;
  }

  if (conv.kind === "direct") {
    if (currentUserId && conv.lastMessageSenderId === currentUserId) {
      return `我: ${formatted}`;
    }
    return formatted;
  }

  return formatted;
}

function SidebarResizeHandle({ width, onChange }: { width: number; onChange: (width: number) => void }) {
  const drag = useRef<{ id: number; start: number; width: number } | null>(null);
  const change = (value: number) => {
    const next = clampSidebarWidth(value);
    onChange(next);
    saveStoredSidebarWidth(next);
  };
  const cancel = (handle: HTMLDivElement) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    handle.parentElement?.style.setProperty("--dl-sidebar-w", active.width + "px");
    handle.setAttribute("aria-valuenow", String(active.width));
    if (handle.hasPointerCapture(active.id)) handle.releasePointerCapture(active.id);
  };
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="调整会话列表宽度"
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={MAX_SIDEBAR_WIDTH}
      aria-valuenow={width}
      title="拖动或用左右键调整宽度，双击恢复默认"
      data-testid="sidebar-resize-handle"
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: event.clientX, width };
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (active?.id !== event.pointerId) return;
        // Preview only the pane width. Commit once, without re-rendering every row on each move.
        const next = clampSidebarWidth(active.width + event.clientX - active.start);
        event.currentTarget.parentElement?.style.setProperty("--dl-sidebar-w", next + "px");
        event.currentTarget.setAttribute("aria-valuenow", String(next));
      }}
      onPointerUp={(event) => {
        const active = drag.current;
        if (active?.id !== event.pointerId) return;
        drag.current = null;
        const next = clampSidebarWidth(active.width + event.clientX - active.start);
        event.currentTarget.parentElement?.style.setProperty("--dl-sidebar-w", next + "px");
        event.currentTarget.setAttribute("aria-valuenow", String(next));
        if (next !== width) change(next);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.id === event.pointerId) cancel(event.currentTarget);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") return cancel(event.currentTarget);
        if (drag.current) return;
        const step = event.shiftKey ? 32 : 8;
        switch (event.key) {
          case "ArrowLeft": change(width - step); break;
          case "ArrowRight": change(width + step); break;
          case "Home": change(MIN_SIDEBAR_WIDTH); break;
          case "End": change(MAX_SIDEBAR_WIDTH); break;
          case "Enter": change(DEFAULT_SIDEBAR_WIDTH); break;
          default: return;
        }
        event.preventDefault();
      }}
      onDoubleClick={() => change(DEFAULT_SIDEBAR_WIDTH)}
      className="max-compact:hidden absolute inset-y-0 right-0 z-20 w-1.5 cursor-col-resize touch-none select-none transition-colors hover:bg-dl-lane-shared/35 focus-visible:bg-dl-lane-shared/55 active:bg-dl-lane-shared/55"
    />
  );
}

export function ConversationSidebar() {
  const activeLane = useLaneStore((state) => state.activeLane);
  const mobileView = useLaneStore((state) => state.mobileView);
  const setMobileView = useLaneStore((state) => state.setMobileView);
  const openDetailsInspector = useLaneStore((state) => state.openDetailsInspector);
  const conversations = useWorkspaceStore((state) => state.conversations);
  const conversationOrder = useWorkspaceStore((state) => state.conversationOrder);
  const pinnedConversationIds = useWorkspaceStore((state) => state.pinnedConversationIds);
  const activeConversationId = useWorkspaceStore((state) => state.activeConversationId);
  const selectConversation = useWorkspaceStore((state) => state.selectConversation);
  const togglePinConversation = useWorkspaceStore((state) => state.togglePinConversation);
  const setConversationNotificationLevel = useWorkspaceStore((state) => state.setConversationNotificationLevel);
  const createGroup = useWorkspaceStore((state) => state.createGroup);
  const leaveGroup = useWorkspaceStore((state) => state.leaveGroup);
  const drafts = useWorkspaceStore((state) => state.drafts);
  const members = useWorkspaceStore((state) => state.members);
  const currentUser = useWorkspaceStore((state) => state.currentUser);
  const p2pRoom = useWorkspaceStore((state) => state.p2pRoom);
  const p2pDraft = useWorkspaceStore((state) => state.p2pDraft);
  const typingByConv = useWorkspaceStore((state) => state.typingByConv);

  const [filter, setFilter] = useState<ConversationFilter>("all");
  const [kind, setKind] = useState<ConversationKindFilter>("all");
  const unfiltered = filter === "all" && kind === "all";
  const [confirmLeaveTarget, setConfirmLeaveTarget] = useState<{ id: string; title: string } | null>(null);
  const [leavingGroup, setLeavingGroup] = useState(false);
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [groupTitle, setGroupTitle] = useState("");
  const [groupEmoji, setGroupEmoji] = useState("");
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => loadStoredSidebarWidth());
  const sidebarStyle = { "--dl-sidebar-w": sidebarWidth + "px" } as React.CSSProperties;
  const resizeHandle = <SidebarResizeHandle width={sidebarWidth} onChange={setSidebarWidth} />;

  const visibleConversations = useMemo(() => conversationRows({
    conversations, conversationOrder, pinnedConversationIds, members, currentUserId: currentUser?.id, filter, kind, query,
  }), [conversations, conversationOrder, pinnedConversationIds, members, currentUser?.id, filter, kind, query]);

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupTitle.trim()) return;
    if (selectedMemberIds.length === 0) {
      setCreateError("请至少选择 1 位空间成员");
      return;
    }
    setCreateError("");
    setCreating(true);
    try {
      await createGroup(groupTitle.trim(), selectedMemberIds, groupEmoji || undefined);
      setGroupTitle("");
      setGroupEmoji("");
      setSelectedMemberIds([]);
      setCreateOpen(false);
      setMobileView("chat");
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "创建群聊失败");
    } finally {
      setCreating(false);
    }
  };

  if (activeLane === "p2p") {
    return (
      <aside
        aria-label="私密直连会话列表"
        style={sidebarStyle}
        className={cn(
          "dl-glass-chrome relative flex h-full w-[var(--dl-sidebar-w)] shrink-0 flex-col border-r border-dl-border-hairline",
          "max-compact:flex-1 max-compact:min-h-0 max-compact:w-full max-compact:border-r-0",
          mobileView === "chat" && "max-compact:hidden"
        )}
      >
        {resizeHandle}
        <div className="flex items-center justify-between gap-2 border-b border-dl-border-hairline px-4 max-narrow:px-3 py-3.5">
          <h2 className="truncate text-sm font-semibold text-dl-text-primary">私密直连</h2>
          <PrivateRoomAction action="replace">
            <Button
              size="sm"
              variant="secondary"
              className="shrink-0 border-dl-lane-direct/35 bg-dl-lane-direct/15 text-dl-lane-direct hover:bg-dl-lane-direct/25 max-compact:min-h-11"
            >
              <Plus className="size-3.5" strokeWidth={2} />
              新建房间
            </Button>
          </PrivateRoomAction>
        </div>

        <div className="dl-scroll flex-1 overflow-y-auto p-3 space-y-2.5">
          {p2pRoom ? (
            <div className="dl-glass-elevated rounded-2xl border border-dl-lane-direct/35 p-3 space-y-2.5">
              <Button
                variant="ghost"
                onClick={() => setMobileView("chat")}
                className="h-auto w-full flex-col items-stretch rounded-xl p-1 text-left"
              >
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-dl-text-primary min-w-0">
                    <ShieldCheck className="size-3.5 shrink-0 text-dl-lane-direct" strokeWidth={2} />
                    <span className="truncate">房间 #{p2pRoom.roomId}</span>
                  </span>
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold",
                      p2pRoom.status === "peer_connected"
                        ? "bg-dl-success/16 text-dl-success"
                        : p2pRoom.status === "waiting_peer" || p2pRoom.status === "connecting"
                          ? "bg-dl-warning/16 text-dl-warning"
                          : "bg-dl-danger/14 text-dl-danger"
                    )}
                  >
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        p2pRoom.status === "peer_connected"
                          ? "bg-dl-success"
                          : p2pRoom.status === "waiting_peer" || p2pRoom.status === "connecting"
                            ? "bg-dl-warning"
                            : "bg-dl-danger"
                      )}
                    />
                    {p2pRoom.status === "peer_connected"
                      ? "对端已连接 2/2"
                      : p2pRoom.status === "waiting_peer"
                        ? "等待对端 1/2"
                        : p2pRoom.status === "connecting"
                          ? "连接信令中"
                          : p2pRoom.status === "room_full"
                            ? "房间已满"
                            : p2pRoom.status === "room_not_found"
                              ? "房间已过期"
                              : "信令未连接"}
                  </span>
                </div>
                <div className="mt-1 truncate text-[11px] font-mono text-dl-text-tertiary">
                  指纹 {p2pRoom.keyFingerprint}
                </div>
                {p2pDraft.trim() ? (
                  <div className="mt-1.5 truncate text-xs">
                    <span className="font-medium text-dl-warning">[草稿] </span>
                    <span className="text-dl-text-secondary">{p2pDraft}</span>
                  </div>
                ) : null}
              </Button>

              <div className="flex items-center justify-end border-t border-dl-border-hairline pt-2">
                <PrivateRoomAction action="leave">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="gap-1.5 px-2.5 text-xs text-dl-danger hover:bg-dl-danger/10 max-compact:min-h-11"
                  >
                    <LogOut className="size-3.5" strokeWidth={1.9} />
                    退出直连房间
                  </Button>
                </PrivateRoomAction>
              </div>
            </div>
          ) : (
            <div className="rounded-2xl border border-dashed border-dl-border-strong p-5 text-center text-xs leading-relaxed text-dl-text-secondary">
              点击「新建房间」生成邀请链接
            </div>
          )}
        </div>
      </aside>
    );
  }

  const selectableMembers = !createOpen ? [] : Object.values(members).filter(
    (m) => m.id !== currentUser?.id && m.role !== "bot"
  );

  return (
    <aside
      aria-label="共享空间对话列表"
      style={sidebarStyle}
      className={cn(
        "dl-glass-chrome relative flex h-full w-[var(--dl-sidebar-w)] shrink-0 flex-col border-r border-dl-border-hairline",
        "max-compact:flex-1 max-compact:min-h-0 max-compact:w-full max-compact:border-r-0",
        mobileView === "chat" && "max-compact:hidden"
      )}
    >
      {resizeHandle}
      <div className="space-y-2 border-b border-dl-border-hairline p-3">
        <div className="flex items-center justify-between px-0.5">
          <div>
            <h2 className="text-[16px] font-semibold tracking-tight text-dl-text-primary">共享空间</h2>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="h-8 gap-1 px-2 text-xs max-compact:min-h-11 text-dl-text-secondary hover:text-dl-text-primary"
            onClick={() => setCreateOpen(true)}
          >
            <Plus className="size-3.5" strokeWidth={2} />
            新建群组
          </Button>
        </div>

        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-dl-text-tertiary" />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="筛选对话…"
            aria-label="筛选对话"
            className="pl-9 pr-10 max-compact:min-h-11 [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <IconButton
              type="button"
              label="清空筛选"
              className="absolute inset-y-0 right-0 flex h-full w-10 items-center justify-center rounded-control text-muted hover:text-text max-compact:w-11"
              onClick={(event) => {
                setQuery("");
                event.currentTarget.parentElement?.querySelector("input")?.focus();
              }}
            >
              <X className="size-4" />
            </IconButton>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <SegmentedControl<ConversationFilter>
            label="筛选对话"
            value={filter}
            onValueChange={setFilter}
            options={conversationFilters}
            className="grid min-w-0 flex-1 grid-cols-3 gap-0.5 p-0.5 [&>button]:px-0 [&>button]:text-xs max-compact:[&>button]:text-[13px]"
          />
          <Select label="会话类型" value={kind} options={conversationKinds} onValueChange={(next) => setKind(next as ConversationKindFilter)}
            className="h-[38px] w-[86px] shrink-0 gap-0.5 rounded-control px-2 text-xs max-compact:h-[50px] max-compact:w-[96px] max-compact:text-[13px]" />
        </div>
      </div>

      <div className="dl-scroll flex-1 overflow-y-auto p-2 space-y-1">
        {visibleConversations.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-10 text-center text-[13px] text-dl-text-secondary">
            <p role="status">{unfiltered && !query ? "暂无会话" : "没有匹配的对话"}</p>
            {!unfiltered || query ? (
              <Button variant="ghost" className="text-dl-lane-shared max-compact:min-h-11" onClick={() => {
                setFilter("all");
                setKind("all");
                setQuery("");
              }}>
                查看全部会话
              </Button>
            ) : (
              <Button variant="ghost" className="text-dl-lane-shared max-compact:min-h-11" onClick={() => setCreateOpen(true)}>
                发起新群聊
              </Button>
            )}
          </div>
        ) : (
          visibleConversations.map(({ conv, directPeer, displayTitle, isBotDirect, isPinned }) => {
            const active = conv.id === activeConversationId;
            const notifLevel: ConversationNotificationLevel = conv.notificationLevel || "all";
            const isMuted = notifLevel === "muted";
            const draft = drafts[conv.id];
            const typing = typingByConv[conv.id]?.[0];
            const timeLabel = formatShortTime(conv.lastMessageAt);
            const previewText = buildSidebarMessagePreview(conv, currentUser?.id, members);
            const rowButton = (
              <Button
                key={conv.id}
                aria-current={active ? "true" : undefined}
                variant="ghost"
                onClick={() => {
                  selectConversation(conv.id);
                  setMobileView("chat");
                }}
                className={cn(
                  "dl-conversation-row relative w-full h-auto justify-start gap-2.5 rounded-control border-transparent px-2.5 py-2.5 text-left transition-colors max-compact:min-h-[72px]",
                  !active && "hover:bg-surface"
                )}
              >
                <Avatar
                  name={displayTitle}
                  src={conv.avatarUrl || directPeer?.avatarUrl}
                  emoji={conv.avatarEmoji}
                  kind={conv.kind === "saved" ? "saved" : conv.kind === "group" ? "group" : isBotDirect ? "bot" : "human"}
                  color={isBotDirect ? directPeer?.avatarColor : undefined}
                  size="md"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="flex min-w-0 items-center gap-1 text-[14px] font-semibold text-dl-text-primary">
                      <span className="truncate">{displayTitle}</span>
                      {notifLevel === "mentions" && <AtSign aria-label="仅 @我 提醒" className="size-3 shrink-0 text-muted" />}
                      {isMuted && (
                        <BellOff
                          aria-label="已开启免打扰"
                          data-testid="muted-conversation-icon"
                          className="size-3 shrink-0 text-dl-text-tertiary"
                          strokeWidth={2}
                        />
                      )}
                      {isPinned && (
                        <Pin
                          aria-label="已置顶会话"
                          className="size-3 shrink-0 text-dl-lane-shared"
                          strokeWidth={2}
                        />
                      )}
                    </span>
                    {timeLabel && (
                      <span className="dl-row-secondary shrink-0 text-[11px] tabular-nums text-dl-text-secondary">
                        {timeLabel}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-1.5">
                    <div className="dl-row-secondary truncate text-xs text-dl-text-secondary">
                      {typing ? (
                        <span className="text-dl-lane-shared">{typing.displayName} {typing.state === "thinking" ? "正在思考…" : "正在输入…"}</span>
                      ) : draft?.text ? (
                        <>
                          <span className="font-semibold text-dl-warning">[草稿] </span>
                          <span>{draft.text}</span>
                        </>
                      ) : previewText.endsWith("[文件][文件]") ? (
                        <AttachmentPreview conv={conv} text={previewText} />
                      ) : (
                        previewText
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {conv.mentionCount > 0 && (
                        <span
                          className="inline-flex h-[18px] items-center gap-0.5 rounded-full bg-dl-warning/18 px-1.5 text-[10px] font-semibold text-dl-warning"
                          title="有人 @提及你"
                          aria-label="有人 @我"
                        >
                          <AtSign className="size-2.5" strokeWidth={2.2} />
                        </span>
                      )}
                      {conv.unreadCount > 0 && (
                        <span
                          data-testid="unread-badge"
                          aria-label={conv.unreadCount + " 条未读"}
                          data-muted={isMuted ? "true" : undefined}
                          className={cn(
                            "inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full px-1.5 text-[10px] font-semibold tabular-nums",
                            isMuted
                              ? "bg-dl-text-tertiary/20 text-dl-text-secondary"
                              : "bg-dl-lane-shared text-dl-on-shared"
                          )}
                        >
                          {conv.unreadCount > 99 ? "99+" : conv.unreadCount}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </Button>
            );

            if (conv.kind === "saved") {
              return rowButton;
            }

            return (
              <ContextMenu key={conv.id}>
                <ContextMenuTrigger asChild>{rowButton}</ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuItem
                    icon={isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                    onSelect={() => void togglePinConversation(conv.id)}
                  >
                    {isPinned ? "取消置顶会话" : "置顶会话"}
                  </ContextMenuItem>
                  <ContextMenuItem
                    icon={<Settings2 className="size-4" />}
                    onSelect={() => {
                      selectConversation(conv.id);
                      setMobileView("chat");
                      openDetailsInspector();
                    }}
                  >
                    {conv.kind === "group" ? "群聊设置" : "会话详情"}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    icon={<Bell className="size-4" />}
                    onSelect={() => void setConversationNotificationLevel(conv.id, "all")}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span>全部提醒</span>
                      {notifLevel === "all" && <Check className="size-3.5 text-dl-lane-shared" />}
                    </span>
                  </ContextMenuItem>
                  <ContextMenuItem
                    icon={<AtSign className="size-4" />}
                    onSelect={() => void setConversationNotificationLevel(conv.id, "mentions")}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span>仅 @我 提醒</span>
                      {notifLevel === "mentions" && (
                        <Check className="size-3.5 text-dl-lane-shared" />
                      )}
                    </span>
                  </ContextMenuItem>
                  <ContextMenuItem
                    icon={<BellOff className="size-4" />}
                    onSelect={() => void setConversationNotificationLevel(conv.id, "muted")}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span>免打扰</span>
                      {notifLevel === "muted" && (
                        <Check className="size-3.5 text-dl-lane-shared" />
                      )}
                    </span>
                  </ContextMenuItem>
                  {conv.kind === "group" && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        tone="danger"
                        icon={<LogOut className="size-4" />}
                        onSelect={() => setConfirmLeaveTarget({ id: conv.id, title: conv.title })}
                      >
                        退出群聊
                      </ContextMenuItem>
                    </>
                  )}
                </ContextMenuContent>
              </ContextMenu>
            );
          })
        )}
      </div>

      <Dialog
        open={Boolean(confirmLeaveTarget)}
        onOpenChange={(open) => {
          if (!open && !leavingGroup) setConfirmLeaveTarget(null);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>确认退出群聊？</DialogTitle>
            <DialogDescription>
              退出「{confirmLeaveTarget?.title}」后，你将不再接收该群消息。若你是群主，群主权限将自动移交给其他成员。
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2 px-6 pb-5 pt-2">
            <Button
              type="button"
              variant="ghost"
              disabled={leavingGroup}
              onClick={() => setConfirmLeaveTarget(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="danger"
              busy={leavingGroup}
              onClick={async () => {
                if (!confirmLeaveTarget) return;
                setLeavingGroup(true);
                try {
                  await leaveGroup(confirmLeaveTarget.id);
                  setConfirmLeaveTarget(null);
                } finally {
                  setLeavingGroup(false);
                }
              }}
            >
              确认退出
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建群聊</DialogTitle>
            <DialogDescription className="sr-only">
              设置群聊名称、可选图标与成员
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateGroup} className="space-y-3 p-6 max-narrow:p-3.5 pt-4">
            <Input
              value={groupTitle}
              onChange={(e) => setGroupTitle(e.target.value)}
              placeholder="群聊名称"
              aria-label="群组名称"
              required
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-dl-text-secondary mr-1">群图标</span>
              {GROUP_EMOJI_PRESETS.map((emoji) => (
                <Button
                  key={emoji}
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`选择群图标 ${emoji}`}
                  onClick={() => setGroupEmoji((prev) => (prev === emoji ? "" : emoji))}
                  className={cn(
                    "size-8 rounded-lg border p-0 text-base",
                    groupEmoji === emoji
                      ? "border-dl-lane-shared bg-dl-lane-shared/14"
                      : "border-dl-border-hairline bg-dl-surface-subtle/50 hover:bg-dl-surface-subtle"
                  )}
                >
                  {emoji}
                </Button>
              ))}
            </div>
            <div className="dl-scroll max-h-48 overflow-y-auto space-y-1 rounded-xl border border-dl-border-hairline p-2">
              {selectableMembers.length === 0 ? (
                <div className="p-2 text-xs text-dl-text-tertiary">暂无其他空间成员</div>
              ) : (
                selectableMembers.map((m) => {
                  const checked = selectedMemberIds.includes(m.id);
                  return (
                    <Button
                      key={m.id}
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setSelectedMemberIds((prev) =>
                          checked ? prev.filter((id) => id !== m.id) : [...prev, m.id]
                        )
                      }
                      className={cn(
                        "w-full justify-between rounded-xl px-2.5",
                        checked && "bg-dl-lane-shared/12 text-dl-lane-shared"
                      )}
                    >
                      <span>{m.displayName}</span>
                      <span className="inline-flex items-center gap-1 text-xs">
                        {checked ? (
                          <>
                            <Check className="size-3.5" strokeWidth={2} />
                            已选
                          </>
                        ) : (
                          "选择"
                        )}
                      </span>
                    </Button>
                  );
                })
              )}
            </div>
            {createError && (
              <div className="text-xs text-dl-danger">{createError}</div>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="primary" busy={creating}>
                创建群组
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </aside>
  );
}
