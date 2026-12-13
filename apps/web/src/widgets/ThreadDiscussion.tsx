import { SearchReturnButton } from "./SearchReturnButton";
import { SendHorizontal } from "lucide-react";
import { useWorkspaceStore, type V1Message } from "@/entities/workspace/store";
import type { useThreadDiscussion } from "@/entities/workspace/use-thread-discussion";
import { renderChatMarkdown } from "@/shared/lib/chat-markdown";
import { Avatar, Button, IconButton, Switch } from "@/shared/ui";
import { MessageRichContent } from "./EmoteSystem";

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

export function ThreadDiscussion({
  root, discussion, replyId,
}: {
  root?: V1Message;
  discussion: ReturnType<typeof useThreadDiscussion>;
  replyId: string | null;
}) {
  const members = useWorkspaceStore((s) => s.members);
  const { view, ready, failed, draft, update, send, reload, unavailable, scroller, target, missing, located } = discussion;
  if (unavailable) {
    return (
      <>
        <SearchReturnButton thread />
        <p role="status" className="p-6 text-center text-sm text-muted">原消息已不可用</p>
      </>
    );
  }
  const replies = view?.replies || [];
  const canSend = ready && Boolean(draft.text.trim()) && !draft.sending;
  const visibleRoot = root && !root.hiddenByCurrentUser && !root.recalledAt ? root : undefined;

  return (
    <div className="flex min-h-0 flex-col flex-1">
      <SearchReturnButton thread />
      <div key={root?.id || view?.rootMessageId} ref={scroller}
        className="dl-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3 py-3">
        {visibleRoot ? (
          <div className="mb-4 rounded-xl bg-dl-surface-subtle px-3 py-2.5">
            <div className="mb-1 truncate text-xs font-semibold text-dl-lane-shared">
              {members[visibleRoot.senderId]?.displayName || visibleRoot.senderName} · 原消息
            </div>
            <div className="min-w-0 text-sm leading-relaxed text-dl-text-primary [overflow-wrap:anywhere]">
              <MessageRichContent msg={visibleRoot} />
            </div>
          </div>
        ) : view?.threadTitle ? (
          <p className="mb-3 px-2 text-sm font-medium text-dl-text-primary [overflow-wrap:anywhere]">{view.threadTitle}</p>
        ) : null}

        {failed ? (
          <div role="status" className="flex flex-wrap items-center justify-center gap-2 text-xs text-dl-text-secondary">
            话题加载失败
            <Button variant="ghost" size="sm" className="min-h-11 min-w-11 font-medium text-dl-lane-shared" onClick={reload}>重试</Button>
          </div>
        ) : !ready ? (
          <p role="status" className="py-4 text-center text-xs text-dl-text-secondary">正在加载话题…</p>
        ) : (
          <>
            <div className="mb-1 flex items-center gap-2 px-1 text-xs text-dl-text-secondary">
              {replies.length ? replies.length + " 条回复" : "还没有回复"}
              <span className="h-px flex-1 bg-dl-border-hairline" />
            </div>
            {missing && (
              <p role="status" className="px-1 py-2 text-xs text-dl-text-secondary">这条回复已不可见</p>
            )}
            {replies.map((reply) => {
              const author = members[reply.authorId];
              const name = author?.displayName || reply.authorName || "成员";
              return (
                <div key={reply.id} data-thread-reply={reply.id} ref={reply.id === replyId ? target : undefined}
                  aria-current={reply.id === located ? "true" : undefined}
                  className="flex items-start gap-2.5 rounded-xl px-1.5 py-3 aria-[current=true]:bg-dl-lane-shared/15">
                  <Avatar name={name} src={author?.avatarUrl} color={author?.avatarColor}
                    kind={author?.role === "bot" ? "bot" : "human"} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-dl-text-primary">{name}</span>
                      <time dateTime={reply.createdAt} className="shrink-0 text-[11px] tabular-nums text-dl-text-secondary">
                        {Number.isFinite(Date.parse(reply.createdAt)) ? clock.format(new Date(reply.createdAt)) : ""}
                      </time>
                    </div>
                    <div className="min-w-0 text-sm leading-relaxed text-dl-text-primary [overflow-wrap:anywhere]">
                      {renderChatMarkdown(reply.plainText, "workspace", "thr_" + reply.id)}
                    </div>
                    {reply.alsoSendToChannel && <p className="mt-1 text-[11px] text-dl-text-secondary">已同步到主会话</p>}
                  </div>
                </div>
              );
            })}
          </>
        )}
      </div>
      <form className="shrink-0 border-t border-dl-border-strong px-3 pb-3" onSubmit={(event) => {
        event.preventDefault();
        if (canSend) void send();
      }}>
        {draft.sendError && <p role="alert" className="pt-2 text-xs text-dl-danger">{draft.sendError}</p>}
        <div className="flex min-h-11 items-center justify-between text-xs text-dl-text-secondary">
          <span>同时发送到主会话</span>
          <Switch label="同时发送到主会话" checked={draft.alsoSend} onCheckedChange={(alsoSend) => update({ alsoSend, sendError: null })} />
        </div>
        <div className="flex min-h-12 items-end gap-1 rounded-xl border border-dl-border-strong p-1 focus-within:border-dl-lane-shared">
          <textarea rows={1} aria-label="回复话题" placeholder="回复话题…" enterKeyHint="send" value={draft.text}
            onChange={(event) => update({ text: event.target.value, sendError: null })}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              if (canSend) void send();
            }}
            className="max-h-28 min-h-11 min-w-0 flex-1 resize-none bg-transparent px-2 py-3 text-sm leading-5 text-dl-text-primary outline-none [field-sizing:content]" />
          <IconButton type="submit" variant="primary" size="lg" disabled={!canSend}
            label={draft.sending ? "正在发送" : "发送话题回复"}>
            <SendHorizontal className="size-4" />
          </IconButton>
        </div>
      </form>
    </div>
  );
}
