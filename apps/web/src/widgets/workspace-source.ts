import { useLaneStore } from "@/entities/lane/store";
import { useWorkspaceStore } from "@/entities/workspace/store";

export function locateWorkspaceSource(conversationId: string, messageId: string, threadRootId?: string) {
  const workspace = useWorkspaceStore.getState();
  const ui = useLaneStore.getState();
  if (!workspace.conversations[conversationId] || ui.activeLane !== "workspace") return;
  ui.closeInspector();
  ui.setMobileView("chat");
  workspace.jumpToMessage(conversationId, threadRootId || messageId);
  if (threadRootId) ui.openThreadInspector(threadRootId, messageId);
}
