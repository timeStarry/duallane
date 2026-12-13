import { useEffect, useMemo, useRef, useState } from "react";
import { apiV1, type SearchFileHit } from "@/shared/lib/api-v1";
import { appendUnique } from "./use-workspace-search";
import { useWorkspaceStore } from "./store";
import { visibleFiles } from "./message-recalls";

const EMPTY: SearchFileHit[] = [];
interface MediaPage {
  items: SearchFileHit[];
  offset: number;
  hasMore: boolean;
  status: "loading" | "ready" | "failed";
}
const initial: MediaPage = { items: EMPTY, offset: 0, hasMore: false, status: "loading" };

function pruneMedia(page: MediaPage): MediaPage {
  const items = visibleFiles(page.items, useWorkspaceStore.getState().recalledMessageIds);
  return items === page.items ? page : { ...page, items };
}

export function useConversationMedia(conversationId: string | null) {
  const request = useMemo(() => conversationId ? { id: conversationId } : null, [conversationId]);
  const [result, setResult] = useState<{ request: typeof request; page: MediaPage }>();
  const controller = useRef<AbortController | null>(null);
  const page = result?.request === request ? result.page : initial;

  useEffect(() => useWorkspaceStore.subscribe((state, previous) => {
    if (state.recalledMessageIds === previous.recalledMessageIds) return;
    setResult((old) => {
      if (!old) return old;
      const filtered = pruneMedia(old.page);
      return filtered === old.page ? old : { ...old, page: filtered };
    });
  }), []);

  useEffect(() => {
    if (!request) return;
    const active = new AbortController();
    controller.current = active;
    void Promise.resolve().then(() => {
      if (!active.signal.aborted) void fetchPage(request, initial, active);
    });
    return () => active.abort();
  }, [request]);

  async function fetchPage(scope: { id: string }, current: MediaPage, active: AbortController) {
    setResult({ request: scope, page: pruneMedia({ ...current, status: "loading" }) });
    try {
      const data = await apiV1.listConversationMedia(scope.id, "all", 40, current.offset, active.signal);
      if (active.signal.aborted) return;
      setResult({ request: scope, page: pruneMedia({
        items: appendUnique(current.items, data.items),
        offset: current.offset + data.items.length,
        hasMore: data.hasMore && data.items.length > 0,
        status: "ready",
      }) });
    } catch {
      if (!active.signal.aborted) setResult({ request: scope, page: pruneMedia({ ...current, status: "failed" }) });
    }
  }

  function more() {
    const active = controller.current;
    if (!request || !active || active.signal.aborted || page.status === "loading") return;
    void fetchPage(request, page, active);
  }

  return {
    items: page.items, loading: Boolean(request && page.status === "loading"), failed: page.status === "failed",
    hasMore: page.hasMore, more,
  };
}
