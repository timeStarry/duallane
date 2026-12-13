import { rememberSearch, restoringSearch } from "@/entities/workspace/search-return";
import { formatAttachmentSize } from "@/shared/lib/download";
import { locateWorkspaceSource } from "./workspace-source";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { FileText, Hash, LockKeyhole, MessageSquare, MessagesSquare, Search, X } from "lucide-react";
import { useLaneStore } from "@/entities/lane/store";
import { useWorkspaceStore } from "@/entities/workspace/store";
import { useWorkspaceSearch, type SearchKind, type SearchScope } from "@/entities/workspace/use-workspace-search";
import { highlightMatch } from "@/shared/lib/highlight-match";
import { localWorkspaceMatches } from "@/entities/workspace/search-preview";
import {
  Avatar, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
  IconButton, Input, SegmentedControl,
} from "@/shared/ui";

const filters = [
  { value: "all", label: "全部" },
  { value: "messages", label: "消息" },
  { value: "files", label: "文件" },
] as const;

function formatSearchTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  return date.toLocaleDateString("zh-CN", {
    year: date.getFullYear() === today.getFullYear() ? undefined : "numeric",
    month: "numeric", day: "numeric",
  });
}

export function CommandSearchModal() {
  const open = useLaneStore((s) => s.searchOpen);
  const lane = useLaneStore((s) => s.activeLane);
  const session = useWorkspaceStore((s) => lane === "p2p" ? s.p2pSessionEpoch : s.sessionEpoch);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.isComposing || event.altKey || event.shiftKey) return;
      const state = useLaneStore.getState();
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        state.setSearchOpen(!state.searchOpen);
      } else if (key === "f") {
        const active = useWorkspaceStore.getState();
        if (state.activeLane === "p2p" && active.p2pRoom) {
          event.preventDefault();
          state.setSearchOpen(true);
        } else if (state.activeLane === "workspace" && active.activeConversationId) {
          event.preventDefault();
          state.openSearchInConversation(active.activeConversationId);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!open) return null;
  // The two lanes never share a query, result set, or request lifetime.
  return <SearchDialog key={lane + session} direct={lane === "p2p"} />;
}

function SearchDialog({ direct }: { direct: boolean }) {
  const setOpen = useLaneStore((s) => s.setSearchOpen);
  const setScopeId = useLaneStore((s) => s.openSearchInConversation);
  const selectedId = useLaneStore((s) => s.searchConversationId);
  const conversationId = direct ? null : selectedId;
  const conversation = useWorkspaceStore((s) => conversationId ? s.conversations[conversationId] : null);
  const activeChat = useWorkspaceStore((s) => direct ? null : s.activeConversationId);
  const [origin] = useState(() => direct ? null : restoringSearch());
  const [query, setQuery] = useState(origin?.query || "");
  const [scope, setScope] = useState<SearchScope>(origin?.scope || "all");
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const term = query.trim();

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || (target !== input.current && !target.hasAttribute("data-search-hit"))) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-search-hit]:enabled"));
    if (!items.length) return;
    if (event.key === "Enter" && target === input.current) {
      event.preventDefault();
      items[0].click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = items.findIndex((item) => item === target);
      const next = index < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1)
        : index + (event.key === "ArrowDown" ? 1 : -1);
      (items[next] ?? input.current)?.focus();
    }
  }

  const description = direct ? "仅在本机查找当前房间的消息和文件名"
    : conversationId ? "在当前会话中查找消息或文件名"
    : scope === "files" ? "按文件名查找共享空间中的文件"
    : scope === "messages" ? "在共享空间中查找消息" : "在共享空间中查找联系人、群聊、消息或文件名";
  return (
    <Dialog open onOpenChange={setOpen}>
      <DialogContent size="md" showCloseButton={false}
        className="h-[min(580px,calc(100dvh-32px))] w-[min(660px,calc(100vw-24px))] gap-0 max-compact:h-[calc(100dvh-16px)]"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          if (!origin) input.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (document.querySelector('[role="dialog"][data-state="open"]')) return;
          // A successful jump gives the next Enter press a way back to the
          // same result. Esc still returns to the control that opened search.
          const back = direct ? null : document.querySelector<HTMLButtonElement>("[data-search-return]");
          (back ?? opener.current)?.focus({ preventScroll: true });
        }}
        onKeyDown={navigate}>
        <DialogHeader className="shrink-0 gap-2 px-5 pt-3 pb-3 pr-5 max-narrow:px-3 max-narrow:pt-1">
          <div className="flex items-center gap-2">
            {direct ? <LockKeyhole className="size-4 shrink-0 text-direct" /> : <Search className="size-4 shrink-0 text-shared" />}
            <DialogTitle className="min-w-0 flex-1 truncate tracking-normal">
              {direct ? "查找直连消息" : conversationId ? "搜索本会话" : "全局搜索"}
            </DialogTitle>
            <div className="flex items-center gap-1.5 max-compact:hidden" aria-hidden="true">
              <kbd className="dl-kbd">↑↓</kbd><kbd className="dl-kbd">↵</kbd><kbd className="dl-kbd">ESC</kbd>
            </div>
            <IconButton label="关闭搜索" size="lg" onClick={() => setOpen(false)}><X className="size-5" /></IconButton>
          </div>
          <DialogDescription className="sr-only">{description}</DialogDescription>
          <div className="relative">
            <Input ref={input} value={query} className="h-11 pr-11" autoComplete="off" spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={direct || conversationId ? "搜索消息或文件名…" : "输入关键词、文件名或指令…"}
              aria-label={direct ? "查找直连消息" : conversationId ? "搜索本会话关键词" : "全局搜索关键词"} />
            {query && <IconButton size="lg" label="清空搜索" className="absolute top-0 right-0"
              onClick={() => { setQuery(""); input.current?.focus(); }}><X className="size-4" /></IconButton>}
          </div>
          {direct ? (
            <span aria-hidden="true" className="flex items-center gap-1.5 text-xs text-direct"><LockKeyhole className="size-3.5" />{description}</span>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <SegmentedControl label="结果类型" className="shrink-0 flex-nowrap [&_button]:h-11 [&_button]:min-w-11 [&_button]:px-2"
                value={scope} onValueChange={setScope} options={filters} />
              {conversationId ? (
                <Button variant="ghost" size="lg" className="min-w-0 gap-1 px-2 text-[13px] text-shared"
                  aria-label={"取消限定会话 " + (conversation?.title ?? "")} onClick={() => setScopeId(null)}>
                  <span className="truncate">{conversation?.title || "当前会话"}</span><X className="size-3.5 shrink-0" />
                </Button>
              ) : activeChat ? (
                <Button variant="ghost" size="lg" className="px-1 text-[13px] text-shared"
                  onClick={() => setScopeId(activeChat)}>限定当前会话</Button>
              ) : null}
            </div>
          )}
        </DialogHeader>
        {conversationId && !conversation ? <p className="dl-search-status" role="status">当前会话不可用</p>
          : !term ? <p className="dl-search-status" role="status">{direct ? "输入关键词查找直连消息" : description}</p>
          : direct ? <DirectMatches key={term} query={term} />
          : <WorkspaceMatches key={JSON.stringify([term, scope, conversationId])} query={term} scope={scope} conversationId={conversationId} />}
      </DialogContent>
    </Dialog>
  );
}

const directPageSize = 30;

function DirectMatches({ query }: { query: string }) {
  const room = useWorkspaceStore((s) => s.p2pRoom);
  const messages = useWorkspaceStore((s) => s.p2pMessages);
  const epoch = useWorkspaceStore((s) => s.p2pSessionEpoch);
  const list = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(directPageSize);
  const term = query.toLowerCase();
  const matches = useMemo(() => messages.filter((msg) =>
    msg.text.toLowerCase().includes(term) || msg.attachment?.fileName.toLowerCase().includes(term)
  ).reverse(), [messages, term]);

  useEffect(() => {
    if (limit === directPageSize) return;
    // The last page removes the “more” button. Keep keyboard navigation
    // at the first newly revealed hit, even when that control disappears.
    list.current?.querySelectorAll<HTMLButtonElement>("[data-search-hit]")[limit - directPageSize]?.focus();
  }, [limit]);

  if (!room || !matches.length) {
    return <p className="dl-search-status" role="status">{room ? "当前房间中没有找到匹配的内容" : "当前没有进行中的直连"}</p>;
  }

  return (
    <div ref={list} className="dl-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-4">
      <p className="dl-search-heading" role="status">找到 {matches.length} 条结果</p>
      {matches.slice(0, limit).map((msg) => (
        <Button key={msg.id} variant="ghost" data-search-hit className="dl-search-row" onClick={() => {
          if (useWorkspaceStore.getState().p2pSessionEpoch !== epoch) return;
          const lane = useLaneStore.getState();
          lane.setMobileView("chat");
          lane.setSearchOpen(false);
          useLaneStore.setState({ directMatch: { epoch, messageId: msg.id } });
        }}>
          <span className="dl-search-symbol bg-direct-soft text-direct">
            {msg.attachment ? <FileText className="size-4" /> : <MessageSquare className="size-4" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="flex-1 truncate font-semibold text-direct">{msg.isOwn ? "我" : "对方"}</span>
              <time className="shrink-0 text-xs tabular-nums text-muted">{formatSearchTime(msg.createdAt)}</time>
            </span>
            <span className="mt-1 line-clamp-2 wrap-anywhere text-text [&_mark]:bg-direct-soft">
              {highlightMatch(msg.attachment?.fileName.toLowerCase().includes(term) ? msg.attachment.fileName : msg.text, query, true)}
            </span>
          </span>
        </Button>
      ))}
      {matches.length > limit && (
        <Button variant="ghost" className="min-h-11 w-full text-[13px] text-direct" onClick={() => setLimit((count) => count + directPageSize)}>
          查看更多
        </Button>
      )}
    </div>
  );
}

function WorkspaceMatches({ query, scope, conversationId }: {
  query: string;
  scope: SearchScope;
  conversationId: string | null;
}) {
  const preview = useWorkspaceStore((s) => s.isPreviewMode);
  const local = useWorkspaceStore((s) => s.isPreviewMode ? s.messagesByConv : null);
  const members = useWorkspaceStore((s) => s.members);
  const currentUser = useWorkspaceStore((s) => s.currentUser);
  const conversations = useWorkspaceStore((s) => s.conversations);
  const order = useWorkspaceStore((s) => s.conversationOrder);
  const { list, capture, matches: remote, status: requestStatus, retry, failed, pending, hasMore, loadMore } =
    useWorkspaceSearch(query, scope, conversationId, preview);
  const results = local ? localWorkspaceMatches(local, query, scope, conversationId) : remote;
  const visibleRoom = (id: string) => (!conversationId || id === conversationId) && Object.hasOwn(conversations, id);
  const matches = {
    messages: results.messages.filter((m) => visibleRoom(m.conversationId)),
    files: results.files.filter((f) => f.conversationId ? visibleRoom(f.conversationId) : !conversationId),
  };
  // The server offset counts raw rows. A full page can disappear after recalls.
  const showMessages = scope !== "files" && (matches.messages.length > 0 || hasMore.messages);
  const showFiles = scope !== "messages" && (matches.files.length > 0 || hasMore.files);
  const status = preview ? "ready" : requestStatus;
  const term = query.toLowerCase();
  const global = !conversationId && scope === "all";
  const contacts = global ? Object.values(members).filter((member) => member.id !== currentUser?.id &&
    [member.displayName, member.remark, member.nickname, member.handle]
      .some((name) => name?.toLowerCase().includes(term))).slice(0, 6) : [];
  const groups = global ? order.map((id) => conversations[id]).filter((c) =>
    c?.kind === "group" && c.title.toLowerCase().includes(term)).slice(0, 5) : [];

  function openHit(row: HTMLButtonElement, room: string, messageId: string, rootId?: string) {
    const point = capture(row);
    useLaneStore.getState().setSearchOpen(false);
    locateWorkspaceSource(room, messageId, rootId);
    if (point) rememberSearch(point, room, rootId || messageId);
  }

  function openConversation(id: string) {
    const lane = useLaneStore.getState();
    lane.setSearchOpen(false);
    lane.closeInspector();
    lane.setMobileView("chat");
    useWorkspaceStore.getState().selectConversation(id);
  }

  function more(kind: SearchKind) {
    if (!hasMore[kind]) return null;
    const label = kind === "messages" ? "消息" : "文件";
    return (
      <Button variant="ghost" size="lg" disabled={!!pending}
        className="w-full text-[13px] text-shared" onClick={() => void loadMore(kind)}>
        {pending === kind ? "正在加载…" : failed === kind ? "重试加载" + label : "加载更多" + label}
      </Button>
    );
  }

  return (
    <div ref={list} className="dl-scroll relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
      {contacts.length > 0 && (
        <section>
          <h3 className="dl-search-heading">联系人</h3>
          {contacts.map((member) => (
            <Button key={member.id} variant="ghost" data-search-hit className="dl-search-row" onClick={() => {
              const lane = useLaneStore.getState();
              lane.setSearchOpen(false);
              lane.openProfileModal(member.id);
            }}>
              <Avatar name={member.displayName} src={member.avatarUrl} color={member.avatarColor}
                kind={member.role === "bot" ? "bot" : "human"} size="sm" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{highlightMatch(member.displayName, query)}</span>
                {member.handle && <span className="block truncate text-xs text-muted">@{highlightMatch(member.handle, query)}</span>}
              </span>
              <span className="text-xs text-muted">名片</span>
            </Button>
          ))}
        </section>
      )}
      {groups.length > 0 && (
        <section>
          <h3 className="dl-search-heading">群聊</h3>
          {groups.map((group) => (
            <Button key={group.id} variant="ghost" data-search-hit className="dl-search-row" onClick={() => openConversation(group.id)}>
              <span className="dl-search-symbol"><Hash className="size-4" /></span>
              <span className="min-w-0 truncate font-medium">{highlightMatch(group.title, query)}</span>
            </Button>
          ))}
        </section>
      )}
      {showMessages && (
        <section>
          <h3 className="dl-search-heading">消息</h3>
          {matches.messages.map((item) => (
            <Button key={item.id} variant="ghost" data-search-hit className="dl-search-row"
              data-search-anchor={"message:" + item.id} onClick={(e) => openHit(e.currentTarget, item.conversationId, item.id, item.threadRootId)}>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-semibold">
                    {conversationId ? item.authorName : conversations[item.conversationId]?.title || item.authorName}
                  </span>
                  {item.threadRootId && <span className="inline-flex shrink-0 items-center gap-1 text-xs text-shared"><MessagesSquare className="size-3.5" />话题</span>}
                  <time className="shrink-0 text-xs tabular-nums text-muted">{formatSearchTime(item.createdAt)}</time>
                </span>
                <span className="mt-1 line-clamp-2 wrap-anywhere text-muted">
                  {!conversationId && conversations[item.conversationId]?.kind === "group" && item.authorName + "："}
                  {highlightMatch(item.plainText, query, true)}
                </span>
              </span>
            </Button>
          ))}
          {more("messages")}
        </section>
      )}
      {showFiles && (
        <section>
          <h3 className="dl-search-heading">文件与媒体</h3>
          {matches.files.map(({ id, conversationId: room, sourceMessageId, threadRootId, fileName, byteSize, createdAt }) => (
            <Button key={id} variant="ghost" data-search-hit className="dl-search-row" disabled={!room || !sourceMessageId}
              data-search-anchor={"file:" + id} onClick={(e) => room && sourceMessageId && openHit(e.currentTarget, room, sourceMessageId, threadRootId)}>
              <span className="dl-search-symbol"><FileText className="size-4" /></span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere font-medium" title={fileName}>
                    {highlightMatch(fileName, query, true)}
                  </span>
                  <span className="shrink-0 text-xs text-muted">{room && sourceMessageId ? threadRootId ? "查看话题" : "定位原消息" : "来源不可用"}</span>
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                  {!conversationId && room && conversations[room]?.title && (
                    <span className="min-w-0 flex-1 basis-12 truncate" title={conversations[room].title}>{conversations[room].title}</span>
                  )}
                  <span className="shrink-0 tabular-nums">{formatAttachmentSize(byteSize)}</span>
                  <time className="shrink-0 tabular-nums" dateTime={createdAt}>{formatSearchTime(createdAt)}</time>
                </span>
              </span>
            </Button>
          ))}
          {more("files")}
        </section>
      )}
      {status === "loading" ? <p role="status" className="dl-search-status">正在搜索…</p>
        : status === "failed" ? (
          <div role="status" className="dl-search-status">
            <p>搜索暂时不可用</p>
            <Button className="mt-2" onClick={retry}>重试</Button>
          </div>
        ) : !contacts.length && !groups.length && !showMessages && !showFiles && (
          <p role="status" className="dl-search-status">{conversationId ? "当前会话中没有找到匹配的内容" : "共享空间中没有找到匹配的内容"}</p>
        )}
    </div>
  );
}
