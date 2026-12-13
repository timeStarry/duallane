import { create } from "zustand";
import { useLaneStore } from "@/entities/lane/store";
import { useWorkspaceStore } from "./store";
import type { SearchKind, SearchScope } from "./use-workspace-search";

// Only a single return point lives in memory. Re-fetch the hits under current
// permissions rather than retaining message text while the dialog is closed.
export interface SearchReturn {
  query: string;
  scope: SearchScope;
  conversationId: string | null;
  offsets: Record<SearchKind, number>;
  anchor: string;
  relativeTop: number;
  scrollTop: number;
}

export const useSearchReturn = create<(SearchReturn & { returning?: boolean }) | null>(() => null);
let stopWatching: (() => void) | undefined;

export function restoringSearch() {
  const saved = useSearchReturn.getState();
  return saved?.returning ? saved : null;
}

export function clearSearchReturn() {
  stopWatching?.();
  stopWatching = undefined;
  useSearchReturn.setState(null, true);
}

export function rememberSearch(origin: SearchReturn, room: string, targetId: string) {
  clearSearchReturn();
  const { sessionEpoch, currentUser } = useWorkspaceStore.getState();
  const userId = currentUser?.id;
  if (!userId) return;
  const check = () => {
    const state = useWorkspaceStore.getState();
    const nav = useLaneStore.getState();
    const saved = useSearchReturn.getState();
    if (state.sessionEpoch !== sessionEpoch || state.currentUser?.id !== userId ||
        state.authStatus !== "authenticated" ||
        state.activeConversationId !== room || nav.activeLane !== "workspace" ||
        nav.entryView !== "workspace" || nav.mobileView !== "chat" ||
        !Object.hasOwn(state.conversations, room) || nav.searchOpen !== Boolean(saved?.returning)) {
      clearSearchReturn();
      return;
    }
    if (saved) return;
    const target = state.historyTarget;
    if (target?.conversationId !== room || target.messageId !== targetId || target.state === "failed") {
      clearSearchReturn();
    } else if (target.state === "located") {
      useSearchReturn.setState(origin, true);
    }
  };
  const stopSession = useWorkspaceStore.subscribe(check);
  const stopNavigation = useLaneStore.subscribe(check);
  stopWatching = () => { stopSession(); stopNavigation(); };
  check();
}

export function reopenSearch() {
  const saved = useSearchReturn.getState();
  if (!saved) return;
  useSearchReturn.setState({ ...saved, returning: true }, true);
  useLaneStore.getState().openSearchInConversation(saved.conversationId);
}
