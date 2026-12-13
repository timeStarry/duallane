import { useMemo, useState } from "react";
import { editDraftText, messageDraft, sameEditDraft } from "@/entities/workspace/draft-mentions";
import { compareEditRevision } from "@/entities/workspace/message-revisions";
import { MESSAGE_EDIT_CONFLICT, useWorkspaceStore, type V1Message } from "@/entities/workspace/store";
import type { WorkspaceDraft } from "@/shared/lib/draft-db";

interface MessageEdit {
  target: V1Message;
  draft: WorkspaceDraft;
  saving?: symbol;
  error?: string;
  checking?: symbol;
  review?: V1Message;
  reviewFailed?: boolean;
}

// An edit belongs to its original message. It never replaces a new-message draft
// or its attachments, even while the user switches conversations during a save.
export function useWorkspaceMessageEdit(
  conversationId: string | null,
  messages: ReadonlyMap<string, V1Message>
) {
  const [byConversation, setEdits] = useState<Record<string, MessageEdit | undefined>>({});
  const entry = conversationId ? byConversation[conversationId] : undefined;
  const target = entry && (messages.get(entry.target.id) || entry.target);
  const editingMsg = target && !target.recalledAt ? target : undefined;
  const original = entry?.target;
  const source = useMemo(() => original && messageDraft(original), [original]);
  const unchanged = !!(entry && source && sameEditDraft(source, entry.draft));
  // A socket update can reach the timeline before the user presses Save.
  const conflict = !!(editingMsg && entry && !entry.saving && (entry.error === MESSAGE_EDIT_CONFLICT ||
    compareEditRevision(editingMsg.editedAt, entry.target.editedAt) > 0));
  const startEdit = (message: V1Message) => {
    if (!conversationId || editingMsg) return;
    const draft = messageDraft(message);
    setEdits((prev) => ({
      ...prev,
      [conversationId]: { target: message, draft },
    }));
    return draft.text.length;
  };
  const cancelEdit = () => {
    if (!conversationId) return;
    setEdits((prev) => ({ ...prev, [conversationId]: undefined }));
  };
  const setEditText = (text: string, cursor: number, replaced?: { start: number; end: number }) => {
    if (!conversationId) return;
    setEdits((prev) => {
      const current = prev[conversationId];
      if (!current) return prev;
      const draft = editDraftText(current.draft, text, cursor, undefined, replaced);
      const error = current.error === MESSAGE_EDIT_CONFLICT ? current.error : undefined;
      return { ...prev, [conversationId]: { ...current, draft, error } };
    });
  };
  const reviewEdit = async () => {
    if (!conversationId || !entry || !conflict || entry.checking) return;
    const checking = Symbol();
    setEdits((prev) => ({ ...prev, [conversationId]: { ...entry, checking, reviewFailed: false } }));
    const review = await useWorkspaceStore.getState().reviewWorkspaceEdit(entry.target);
    setEdits((prev) => {
      const current = prev[conversationId];
      if (current?.checking !== checking) return prev;
      return { ...prev, [conversationId]: { ...current, checking: undefined, review, reviewFailed: !review } };
    });
  };
  const closeReview = (accept: boolean) => {
    if (!conversationId || !entry?.review) return;
    const reviewed = entry.review;
    setEdits((prev) => {
      const current = prev[conversationId];
      if (current?.review !== reviewed) return prev;
      // Only the exact version the user just read is approved for retry.
      return { ...prev, [conversationId]: { ...current, review: undefined,
        ...(accept && { target: reviewed, error: undefined }) } };
    });
  };
  const saveEdit = async () => {
    if (!conversationId || !editingMsg || !entry?.draft.text.trim() || entry.saving || conflict || unchanged) return;
    const saving = Symbol();
    setEdits((prev) => ({ ...prev, [conversationId]: { ...entry, saving, error: undefined } }));
    let error = "编辑未保存。内容已保留，请重试。";
    const ok = await useWorkspaceStore.getState().editWorkspaceMessage(
      conversationId, editingMsg.id, entry.draft.text,
      { target: entry.target, mentions: entry.draft.mentions, onError: (message) => { error = message; } }
    );
    const latest = useWorkspaceStore.getState().messagesByConv[conversationId]?.find((item) => item.id === editingMsg.id);
    setEdits((prev) => {
      const current = prev[conversationId];
      if (current?.saving !== saving) return prev;
      const finished = ok && current.draft === entry.draft;
      // New typing during a save continues from the acknowledged revision.
      const target = latest && ok ? latest : current.target;
      return {
        ...prev,
        [conversationId]: finished ? undefined : { ...current, target, saving: undefined, error: ok ? undefined : error },
      };
    });
  };

  return {
    editingMsg,
    editText: entry?.draft.text ?? "",
    editUnchanged: unchanged,
    editError: conflict ? MESSAGE_EDIT_CONFLICT : editingMsg && entry?.error,
    editConflict: conflict,
    review: conflict && entry?.review ? messageDraft(entry.review).text : undefined,
    checkingEdit: Boolean(entry?.checking),
    reviewFailed: entry?.reviewFailed,
    reviewEdit,
    closeReview,
    savingEdit: Boolean(editingMsg && entry?.saving),
    startEdit,
    setEditText,
    cancelEdit,
    saveEdit,
  };
}
