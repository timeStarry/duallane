import { useState } from "react";
import { X } from "lucide-react";
import { Button, IconButton } from "@/shared/ui";
import { useWorkspaceStore } from "@/entities/workspace/store";

export function HistoryNotice({ conversationId, failed, reload }: {
  conversationId: string;
  failed: boolean;
  reload: () => void;
}) {
  const target = useWorkspaceStore((s) => s.historyTarget);
  const dismiss = useWorkspaceStore((s) => s.dismissHistoryTarget);
  const jump = useWorkspaceStore((s) => s.jumpToMessage);
  const locating = target?.conversationId === conversationId && target.state !== "located";
  if (!locating && !failed) return null;
  const loading = locating && target.state === "loading";
  return (
    <div className="flex min-h-11 shrink-0 items-center justify-center gap-1 px-3 text-xs text-dl-text-secondary bg-dl-surface" role="status">
      <span>{loading ? "正在定位消息…" : locating ? "暂时无法定位这条消息" : "近期消息同步失败"}</span>
      {!loading && (
        <Button variant="ghost" size="sm" className="min-h-11 px-3 font-medium text-dl-lane-shared"
          onClick={() => locating ? jump(conversationId, target.messageId) : reload()}>重试</Button>
      )}
      {locating && (
        <IconButton size="lg" label={loading ? "取消定位" : "关闭定位提示"} onClick={dismiss}
          className="grid size-11 shrink-0 place-items-center">
          <X size={16} aria-hidden="true" />
        </IconButton>
      )}
    </div>
  );
}

export function HistoryGap({ conversationId, after }: { conversationId: string; after: string }) {
  const load = useWorkspaceStore((s) => s.loadHistoryGap);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  return (
    <div className="my-2 flex items-center gap-2 px-3">
      <span aria-hidden="true" className="h-px flex-1 bg-dl-border-strong" />
      <Button variant="ghost" size="sm" disabled={state === "loading"}
        className="min-h-11 px-2 text-xs font-medium text-dl-lane-shared" onClick={async () => {
          setState("loading");
          const loaded = await load(conversationId, after);
          setState(loaded ? "idle" : "failed");
        }}>
        {state === "loading" ? "正在加载…" : state === "failed" ? "加载失败，重试" : "继续加载后续消息"}
      </Button>
      <span aria-hidden="true" className="h-px flex-1 bg-dl-border-strong" />
    </div>
  );
}
