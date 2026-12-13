import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { clearSearchReturn, restoringSearch, type SearchReturn } from "./search-return";
import { apiV1, type SearchResponse } from "@/shared/lib/api-v1";
import { useWorkspaceStore } from "./store";
import { visibleSearch } from "./message-recalls";

export type SearchKind = keyof SearchResponse;
export type SearchScope = "all" | SearchKind;
const PAGE_SIZE = 20;
const MAX_SEARCH_LIMIT = 100;

export function appendUnique<T extends { id: string }>(current: T[], page: T[]): T[] {
  const seen = new Set(current.map((hit) => hit.id));
  const merged = current.slice();
  for (const hit of page) {
    if (!seen.has(hit.id)) {
      seen.add(hit.id);
      merged.push(hit);
    }
  }
  return merged;
}

interface Results {
  matches: SearchResponse;
  offsets: Record<SearchKind, number>;
  hasMore: Record<SearchKind, boolean>;
}

function pruneResults(page: Results): Results {
  const matches = visibleSearch(page.matches, useWorkspaceStore.getState().recalledMessageIds);
  return matches === page.matches ? page : { ...page, matches };
}

function firstPage(matches: SearchResponse, limit = PAGE_SIZE): Results {
  const messages = matches.messages.length;
  const files = matches.files.length;
  return {
    matches,
    offsets: { messages, files },
    hasMore: { messages: messages === limit, files: files === limit },
  };
}

function appendPage(page: Results, kind: SearchKind, next: SearchResponse, limit: number): Results {
  const count = next[kind].length;
  return {
    matches: kind === "messages"
      ? { ...page.matches, messages: appendUnique(page.matches.messages, next.messages) }
      : { ...page.matches, files: appendUnique(page.matches.files, next.files) },
    // Consume every returned row, including overlaps and recalled hits.
    offsets: { ...page.offsets, [kind]: page.offsets[kind] + count },
    hasMore: { ...page.hasMore, [kind]: count === limit },
  };
}

// The keyed results view owns one query and scope. Its input stays mounted when the key changes.
export function useWorkspaceSearch(query: string, scope: SearchScope, conversationId: string | null, preview: boolean) {
  const [origin] = useState(restoringSearch);
  // Radix may mount the portal after the outer dialog. Consume the point
  // here, once this keyed results view has captured the restoration target.
  useEffect(() => {
    if (origin && restoringSearch() === origin) clearSearchReturn();
  }, [origin]);
  const list = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(() => firstPage({ messages: [], files: [] }));
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<SearchKind | null>(null);
  const [failed, setFailed] = useState<SearchKind | null>(null);
  const current = useRef<AbortController | null>(null);
  const paging = useRef(false);

  // Remove stored hits immediately. A response already on the wire is
  // filtered on arrival, keeping the server's unfiltered paging offsets.
  useEffect(() => useWorkspaceStore.subscribe((state, previous) => {
    if (state.recalledMessageIds !== previous.recalledMessageIds) setPage(pruneResults);
  }), []);

  useEffect(() => {
    if (preview) return;
    const controller = new AbortController();
    current.current = controller;
    const read = (kind: SearchScope, offset: number, limit: number) =>
      apiV1.search(query, kind, {
        conversationId: conversationId || undefined, limit, offset, signal: controller.signal,
      });

    async function fetchResults() {
      // A return may span several pages, with independent file and message
      // offsets. Batch up to the API limit and stop at the first short page.
      const wanted = (kind: SearchKind) =>
        Math.ceil((origin?.offsets[kind] || PAGE_SIZE) / PAGE_SIZE) * PAGE_SIZE;
      const firstLimit = scope === "all" ? PAGE_SIZE : Math.min(MAX_SEARCH_LIMIT, wanted(scope));
      let result = firstPage(await read(scope, 0, firstLimit), firstLimit);
      for (const kind of ["messages", "files"] as const) {
        if (scope !== "all" && scope !== kind) continue;
        while (result.hasMore[kind] && result.offsets[kind] < wanted(kind)) {
          if (controller.signal.aborted) return;
          const limit = Math.min(MAX_SEARCH_LIMIT, wanted(kind) - result.offsets[kind]);
          result = appendPage(result, kind, await read(kind, result.offsets[kind], limit), limit);
        }
      }
      if (controller.signal.aborted) return;
      setPage(pruneResults(result));
      setStatus("ready");
    }

    const timer = setTimeout(() => {
      void fetchResults().catch(() => {
        if (!controller.signal.aborted) setStatus("failed");
      });
    }, origin ? 0 : 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
      current.current = null;
    };
  }, [query, scope, conversationId, origin, attempt, preview]);

  const loadMore = async (kind: SearchKind) => {
    const controller = current.current;
    if (!controller || paging.current || !page.hasMore[kind]) return;
    paging.current = true;
    setPending(kind);
    setFailed(null);
    try {
      const next = await apiV1.search(query, kind, {
        conversationId: conversationId || undefined, limit: PAGE_SIZE, offset: page.offsets[kind], signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setPage((prev) => pruneResults(appendPage(prev, kind, next, PAGE_SIZE)));
    } catch {
      if (!controller.signal.aborted) setFailed(kind);
    } finally {
      if (!controller.signal.aborted) {
        paging.current = false;
        setPending(null);
      }
    }
  };

  const capture = (row: HTMLButtonElement): SearchReturn | null => {
    const container = list.current;
    const anchor = row.dataset.searchAnchor;
    if (!container || !anchor) return null;
    return {
      query, scope, conversationId, offsets: page.offsets, anchor,
      // The list is the offset parent. A dialog scale animation changes client
      // rects, but should never scale how far we scroll a restored page.
      relativeTop: row.offsetTop - container.scrollTop,
      scrollTop: container.scrollTop,
    };
  };

  useLayoutEffect(() => {
    const container = list.current;
    if (!container || !origin || (!preview && status !== "ready")) return;
    const row = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-search-anchor]:enabled"))
      .find((el) => el.dataset.searchAnchor === origin.anchor);
    if (!row) {
      container.scrollTop = origin.scrollTop;
      return;
    }
    const top = Math.max(0, Math.min(origin.relativeTop, container.clientHeight - row.offsetHeight));
    container.scrollTop = row.offsetTop - top;
    // Do not steal focus if the user has already started refining a slow search.
    if (!(document.activeElement instanceof HTMLInputElement)) row.focus({ preventScroll: true });
  }, [origin, status, preview]);

  const retry = () => {
    setStatus("loading");
    setAttempt((value) => value + 1);
  };
  return { list, capture, matches: page.matches, hasMore: page.hasMore, status, pending, failed, retry, loadMore };
}
