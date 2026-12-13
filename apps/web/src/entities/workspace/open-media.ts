import { discardUnavailableMedia, useLaneStore } from "@/entities/lane/store";
import { hiddenMediaSources, sourceRecalled } from "./message-recalls";
import { useWorkspaceStore } from "./store";

// A backfill can bring a tombstone without a live recall event. An absent row
// alone is inconclusive, especially for a photo opened from search or a thread.
function reconcileOpenMedia() {
  const lane = useLaneStore.getState();
  if (!lane.inspectorFile && !lane.lightboxItems.length) return;
  const { conversations, messagesByConv, recalledMessageIds } = useWorkspaceStore.getState();
  const removed = new Map<string, Set<string>>();
  discardUnavailableMedia(({ conversationId, sourceMessageId, threadRootId }) => {
    if (!conversationId) return false;
    if (!conversations[conversationId] || sourceRecalled(recalledMessageIds, sourceMessageId, threadRootId)) return true;
    let unavailable = removed.get(conversationId);
    if (!unavailable) {
      unavailable = hiddenMediaSources(messagesByConv[conversationId] ?? []);
      removed.set(conversationId, unavailable);
    }
    return Boolean((sourceMessageId && unavailable.has(sourceMessageId)) || (threadRootId && unavailable.has(threadRootId)));
  });
}

export function observeOpenMedia() {
  const stopWorkspace = useWorkspaceStore.subscribe((state, previous) => {
    if (state.messagesByConv !== previous.messagesByConv || state.recalledMessageIds !== previous.recalledMessageIds ||
        state.conversations !== previous.conversations) reconcileOpenMedia();
  });
  const stopOpen = useLaneStore.subscribe((state, previous) => {
    if (state.lightboxItems !== previous.lightboxItems || state.inspectorFile !== previous.inspectorFile) {
      reconcileOpenMedia();
    }
  });
  reconcileOpenMedia();
  return () => {
    stopOpen();
    stopWorkspace();
  };
}
