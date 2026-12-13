import { useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError } from "@/shared/lib/api-v1";
import { useWorkspaceStore } from "./store";

interface ThreadDraft {
  text: string;
  alsoSend: boolean;
  sending: boolean;
  sendError: string | null;
}

const emptyDraft: ThreadDraft = { text: "", alsoSend: false, sending: false, sendError: null };

export function useThreadDiscussion(rootId: string | null, replyId: string | null, conversationId: string | null) {
  const loadThread = useWorkspaceStore((s) => s.loadThread);
  const sendReply = useWorkspaceStore((s) => s.sendThreadReply);
  const epoch = useWorkspaceStore((s) => s.sessionEpoch);
  const view = useWorkspaceStore((s) => rootId ? s.threadsByRootId[rootId] : undefined);
  // The owning panel is keyed by session. Drafts stay in memory when a thread closes.
  const [drafts, setDrafts] = useState<Record<string, ThreadDraft & { conversationId: string; epoch: number }>>({});
  const [attempt, retry] = useState(0);
  const unavailable = useWorkspaceStore((s) => {
    if (!rootId || !conversationId) return false;
    const root = s.messagesByConv[conversationId]?.find((row) => row.id === rootId);
    return Boolean(!s.conversations[conversationId] || s.recalledMessageIds.has(rootId) || root?.hiddenByCurrentUser || root?.recalledAt);
  });
  const request = useMemo(() => rootId && conversationId && !unavailable
    ? { rootId, conversationId, attempt, epoch } : null, [rootId, conversationId, unavailable, attempt, epoch]);
  const [result, setResult] = useState<{ request: typeof request; failed: boolean }>();
  const [located, setLocated] = useState<string | null>(null);
  const submitting = useRef(new Set<string>());
  const scroller = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const ready = Boolean(request && result?.request === request && !result.failed);
  const failed = Boolean(request && result?.request === request && result.failed);
  const candidate = rootId ? drafts[rootId] : undefined;
  const draft = candidate?.conversationId === conversationId && candidate.epoch === epoch ? candidate : emptyDraft;
  const found = ready && Boolean(replyId && view?.replies.some((item) => item.id === replyId));

  // Closing a topic keeps its draft. Losing access to its conversation must forget it.
  useEffect(() => useWorkspaceStore.subscribe((state, previous) => {
    if (state.sessionEpoch === previous.sessionEpoch && state.conversations === previous.conversations &&
        state.messagesByConv === previous.messagesByConv && state.recalledMessageIds === previous.recalledMessageIds) return;
    setDrafts((all) => {
      const entries = Object.entries(all);
      if (!entries.length) return all;
      const kept = entries.filter(([id, entry]) => {
        if (entry.epoch !== state.sessionEpoch || !state.conversations[entry.conversationId] || state.recalledMessageIds.has(id)) return false;
        const rows = state.messagesByConv[entry.conversationId];
        if (rows === previous.messagesByConv[entry.conversationId]) return true;
        const root = rows?.find((row) => row.id === id);
        return !root?.recalledAt && !root?.hiddenByCurrentUser;
      });
      return kept.length === entries.length ? all : Object.fromEntries(kept);
    });
  }), []);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    // Strict Mode can tear down the first effect before a bridge call is issued.
    void Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      try {
        await loadThread(request.rootId, controller.signal, request.conversationId);
        if (!controller.signal.aborted) setResult({ request, failed: false });
      } catch {
        if (!controller.signal.aborted) setResult({ request, failed: true });
      }
    });
    return () => controller.abort();
  }, [request, loadThread]);

  // The Go event stream publishes refreshed thread metadata on the root. Coalesce
  // bursts, keep the reader's position, and let newer requests supersede this one.
  useEffect(() => {
    if (!request || !ready || !conversationId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: AbortController | undefined;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      clearTimeout(timer);
      active?.abort();
      timer = setTimeout(() => {
        const next = new AbortController();
        active = next;
        void loadThread(request.rootId, next.signal, request.conversationId).catch(() => {
          if (!next.signal.aborted) setResult({ request, failed: true });
        });
      }, 240);
    };
    const unsubscribe = useWorkspaceStore.subscribe((state, prev) => {
      const rows = state.messagesByConv[conversationId];
      if (rows === prev.messagesByConv[conversationId]) return;
      const root = rows?.find((m) => m.id === request.rootId);
      const prior = prev.messagesByConv[conversationId]?.find((m) => m.id === request.rootId);
      if (!root || root === prior) return;
      const saved = state.threadsByRootId[request.rootId];
      if (prior?.threadReplyCount !== root.threadReplyCount ||
          prior?.threadLastRepliedAt !== root.threadLastRepliedAt) {
        if (saved && saved !== prev.threadsByRootId[request.rootId] &&
            saved.replies.length === root.threadReplyCount) return;
        refresh();
      }
    });
    document.addEventListener("visibilitychange", refresh);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", refresh);
      clearTimeout(timer);
      active?.abort();
    };
  }, [request, ready, conversationId, loadThread]);

  useEffect(() => {
    if (!ready || !scroller.current) return;
    const list = scroller.current;
    const row = target.current;
    if (!found || !row || !replyId) {
      list.scrollTop = 0;
      return;
    }
    const frame = requestAnimationFrame(() => {
      const offset = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
      list.scrollTop += offset - (list.clientHeight - row.offsetHeight) / 2;
      setLocated(replyId);
    });
    const timer = window.setTimeout(() => setLocated(null), 2400);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [ready, found, replyId, request]);

  function update(patch: Partial<ThreadDraft>) {
    if (!rootId || !conversationId) return;
    const state = useWorkspaceStore.getState();
    if (state.sessionEpoch !== epoch || !state.conversations[conversationId]) return;
    const currentRoot = state.messagesByConv[conversationId]?.find((row) => row.id === rootId);
    if (currentRoot?.hiddenByCurrentUser || currentRoot?.recalledAt) return;
    setDrafts((all) => {
      const next = { ...all };
      const updated = { ...(all[rootId] || emptyDraft), ...patch, conversationId, epoch };
      if (updated.text || updated.alsoSend || updated.sending) next[rootId] = updated;
      else delete next[rootId];
      return next;
    });
  }

  async function send() {
    if (!rootId || !ready || !draft.text.trim() || submitting.current.has(rootId)) return;
    submitting.current.add(rootId);
    update({ sending: true, sendError: null });
    const list = scroller.current;
    try {
      await sendReply(rootId, draft.text.trim(), draft.alsoSend);
      if (epoch !== useWorkspaceStore.getState().sessionEpoch) return;
      setDrafts((all) => {
        const current = all[rootId];
        if (!current) return all;
        const next = { ...all };
        if (current.text === draft.text) delete next[rootId];
        else next[rootId] = { ...current, sending: false };
        return next;
      });
      requestAnimationFrame(() => {
        if (list && list === scroller.current) list.scrollTop = list.scrollHeight;
      });
    } catch (error) {
      const sendError = error instanceof ApiClientError && error.status === 409 && error.code === "v1.thread_retention"
        ? "回复未发送。会话已达保留上限，如需让会话成员看到回复，可选择「同时发送到主会话」。"
        : "未确认发送成功，请核对后再试";
      if (epoch === useWorkspaceStore.getState().sessionEpoch) update({ sending: false, sendError });
    } finally {
      submitting.current.delete(rootId);
    }
  }

  return {
    draft, send, update, ready, failed, unavailable, reload: () => retry((n) => n + 1),
    scroller, target, located: found && located === replyId ? replyId : null, missing: ready && !!replyId && !found,
    view: ready ? view : undefined,
  };
}
