import { openDB, type DBSchema, type IDBPDatabase } from "idb";

export interface DraftMention {
  start: number;
  userId: string;
  label: string;
  autoReply?: true;
  /** A replaced personal @all must be removed or explicitly chosen again. */
  needsConfirmation?: true;
}

export interface WorkspaceDraft {
  text: string;
  replyToMessageId?: string;
  mentions?: DraftMention[];
  /** Recovered source blocks already distinguish literal @names from people. */
  explicitMentionsOnly?: true;
}

interface DualLaneWorkspaceDB extends DBSchema {
  drafts: {
    key: [string, string];
    indexes: { user: string };
    value: WorkspaceDraft & {
      userId: string;
      conversationId: string;
      updatedAt: number;
    };
  };
  scrollPositions: {
    key: [string, string];
    indexes: { user: string };
    value: {
      userId: string;
      conversationId: string;
      scrollTop: number;
      anchorMessageId?: string;
      updatedAt: number;
    };
  };
  meta: {
    key: string;
    value: { userId: string; syncSeq: number };
  };
}

let dbPromise: Promise<IDBPDatabase<DualLaneWorkspaceDB>> | null = null;

function getWorkspaceDB(userId: string) {
  if (!userId || typeof indexedDB === "undefined") return null;
  if (!dbPromise) {
    // The v1 database has no owner metadata. Leave it untouched; even a matching
    // conversation ID cannot prove who wrote a draft on a shared browser.
    dbPromise = openDB<DualLaneWorkspaceDB>("duallane-workspace-v2", 1, {
      upgrade(db) {
        for (const name of ["drafts", "scrollPositions"] as const) {
          const store = db.createObjectStore(name, { keyPath: ["userId", "conversationId"] });
          store.createIndex("user", "userId");
        }
        db.createObjectStore("meta", { keyPath: "userId" });
      },
    }).catch((error: unknown) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

export async function loadWorkspaceDrafts(userId: string): Promise<Record<string, WorkspaceDraft>> {
  try {
    const db = await getWorkspaceDB(userId);
    if (!db) return {};
    const rows = await db.getAllFromIndex("drafts", "user", userId);
    return Object.fromEntries(rows.map(({ conversationId, text, replyToMessageId, mentions, explicitMentionsOnly }) =>
      [conversationId, { text, replyToMessageId, ...(Array.isArray(mentions) && { mentions }),
        ...(explicitMentionsOnly && { explicitMentionsOnly }) }]));
  } catch {
    return {};
  }
}

export async function saveWorkspaceDraft(
  userId: string,
  conversationId: string,
  text: string,
  replyToMessageId?: string,
  mentions?: DraftMention[],
  explicitMentionsOnly?: true
): Promise<void> {
  try {
    const db = await getWorkspaceDB(userId);
    if (!db) return;
    if (!text && !replyToMessageId) {
      await db.delete("drafts", [userId, conversationId]);
      return;
    }
    await db.put("drafts", { userId, conversationId, text, replyToMessageId, mentions, explicitMentionsOnly, updatedAt: Date.now() });
  } catch {
    // Private browsing and exhausted quotas must not interrupt typing.
  }
}

export async function forgetWorkspaceConversation(userId: string, conversationId: string): Promise<void> {
  try {
    const db = await getWorkspaceDB(userId);
    if (!db) return;
    const tx = db.transaction(["drafts", "scrollPositions"], "readwrite");
    await Promise.all([
      tx.objectStore("drafts").delete([userId, conversationId]),
      tx.objectStore("scrollPositions").delete([userId, conversationId]),
      tx.done,
    ]);
  } catch {
    // Authorization and in-memory removal never depend on the browser storage backend.
  }
}

export async function saveWorkspaceScroll(
  userId: string,
  conversationId: string,
  scrollTop: number,
  anchorMessageId?: string
): Promise<void> {
  try {
    const db = await getWorkspaceDB(userId);
    await db?.put("scrollPositions", { userId, conversationId, scrollTop, anchorMessageId, updatedAt: Date.now() });
  } catch {
    // Continue with the in-memory position.
  }
}

export async function loadWorkspaceScrolls(userId: string): Promise<Record<string, number>> {
  try {
    const db = await getWorkspaceDB(userId);
    if (!db) return {};
    const rows = await db.getAllFromIndex("scrollPositions", "user", userId);
    return Object.fromEntries(rows.map(({ conversationId, scrollTop }) => [conversationId, scrollTop]));
  } catch {
    return {};
  }
}

export async function getWorkspaceSyncCursor(userId: string): Promise<number> {
  try {
    const db = await getWorkspaceDB(userId);
    const row = await db?.get("meta", userId);
    return row?.syncSeq ?? 0;
  } catch {
    return 0;
  }
}

export async function setWorkspaceSyncCursor(userId: string, syncSeq: number): Promise<void> {
  try {
    const db = await getWorkspaceDB(userId);
    await db?.put("meta", { userId, syncSeq });
  } catch {
    // The synchronized socket cursor remains authoritative while connected.
  }
}
