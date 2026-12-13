import type { SearchResponse } from "@/shared/lib/api-v1";
import type { V1Message } from "./store";
import type { SearchScope } from "./use-workspace-search";

export function localWorkspaceMatches(
  messages: Record<string, V1Message[]>, query: string, scope: SearchScope, conversationId: string | null,
): SearchResponse {
  const matches: SearchResponse = { messages: [], files: [] };
  const term = query.toLowerCase();
  for (const [room, items] of Object.entries(messages)) {
    if (conversationId && conversationId !== room) continue;
    for (const item of items) {
      if (item.recalledAt || item.hiddenByCurrentUser) continue;
      if (scope !== "files" && item.plainText.toLowerCase().includes(term)) {
        matches.messages.push({
          id: item.id, conversationId: room, threadRootId: item.threadRootId,
          authorName: item.senderName, authorId: item.senderId, plainText: item.plainText, createdAt: item.createdAt,
        });
      }
      if (scope !== "messages") {
        for (const file of item.attachments || []) {
          if (file.fileName.toLowerCase().includes(term)) {
            matches.files.push({
              id: file.id, fileName: file.fileName, mimeType: file.mimeType, byteSize: file.byteSize,
              conversationId: room, threadRootId: item.threadRootId, sourceMessageId: item.id, createdAt: item.createdAt,
            });
          }
        }
      }
    }
  }
  return { messages: matches.messages.reverse(), files: matches.files.reverse() };
}
