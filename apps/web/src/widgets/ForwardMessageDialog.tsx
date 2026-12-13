import { useMemo, useState } from "react";
import { Check } from "lucide-react";
import { useEmoteStore } from "@/entities/emote/store";
import { conversationRows } from "@/entities/workspace/conversation-list";
import { useWorkspaceStore } from "@/entities/workspace/store";
import { Avatar, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input } from "@/shared/ui";

export function ForwardMessageDialog({ messageIds, onClose }: {
  messageIds: string[];
  onClose: (sent: boolean) => void;
}) {
  const conversations = useWorkspaceStore((s) => s.conversations);
  const conversationOrder = useWorkspaceStore((s) => s.conversationOrder);
  const members = useWorkspaceStore((s) => s.members);
  const pinnedConversationIds = useWorkspaceStore((s) => s.pinnedConversationIds);
  const currentUserId = useWorkspaceStore((s) => s.currentUser?.id);
  const [query, setQuery] = useState("");
  const [targetId, setTargetId] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const rows = useMemo(() => conversationRows({
    conversations, conversationOrder, pinnedConversationIds, members, currentUserId, filter: "all", query,
  }), [conversations, conversationOrder, pinnedConversationIds, members, currentUserId, query]);
  const target = rows.find((row) => row.conv.id === targetId);

  async function submit() {
    if (busy || !target) return;
    setBusy(true);
    setFailed(false);
    const state = useWorkspaceStore.getState();
    try {
      await state.forwardMessage(messageIds, target.conv.id);
      if (state.sessionEpoch !== useWorkspaceStore.getState().sessionEpoch) return;
      onClose(true);
      useEmoteStore.getState().showToast("已转发到「" + target.displayTitle + "」");
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(false); }}>
      <DialogContent size="sm" showCloseButton={!busy} className="flex max-h-[90dvh] flex-col">
        <DialogHeader>
          <DialogTitle>{messageIds.length > 1 ? "转发 " + messageIds.length + " 条消息" : "转发消息"}</DialogTitle>
          <DialogDescription>选择接收会话。转发中的 @ 不会再次提醒。</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-3 px-5 py-4 max-narrow:px-4">
          <Input
            value={query}
            disabled={busy}
            onChange={(e) => {
              setQuery(e.target.value);
              setTargetId("");
              setFailed(false);
            }}
            placeholder="搜索目标会话或群聊…"
            aria-label="搜索转发目标会话"
            className="max-compact:min-h-11"
          />
          <div className="dl-scroll max-h-[42dvh] space-y-1 overflow-y-auto">
            {rows.length === 0 && <p role="status" className="py-6 text-center text-sm text-muted">没有匹配的对话</p>}
            {rows.map(({ conv, displayTitle, directPeer, isBotDirect }) => (
              <Button
                key={conv.id}
                type="button"
                variant={targetId === conv.id ? "secondary" : "ghost"}
                disabled={busy}
                aria-pressed={targetId === conv.id}
                className="h-12 w-full justify-start gap-2.5 rounded-xl px-2.5 text-left"
                onClick={() => { setTargetId(conv.id); setFailed(false); }}
              >
                <Avatar name={displayTitle} src={conv.avatarUrl || directPeer?.avatarUrl} emoji={conv.avatarEmoji}
                  kind={conv.kind === "saved" ? "saved" : conv.kind === "group" ? "group" : isBotDirect ? "bot" : "human"}
                  color={directPeer?.avatarColor} size="sm" />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{displayTitle}</span>
                {targetId === conv.id && <Check className="size-4 shrink-0 text-shared" />}
              </Button>
            ))}
          </div>
          {failed && <p role="alert" className="text-[13px] text-danger">未能确认转发结果。请检查目标会话后再试。</p>}
        </div>
        <DialogFooter>
          <span role="status" className="min-w-0 flex-1 truncate text-[13px] font-medium text-text">{target?.displayTitle}</span>
          <Button variant="ghost" className="max-compact:min-h-11" disabled={busy} onClick={() => onClose(false)}>取消</Button>
          <Button variant="primary" className="max-compact:min-h-11" busy={busy} disabled={!target || busy} onClick={() => void submit()}>
            确认转发
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
