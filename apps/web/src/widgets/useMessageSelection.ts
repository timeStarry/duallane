import { useEffect, useState } from "react";
import { useEmoteStore } from "@/entities/emote/store";
import type { V1Message } from "@/entities/workspace/store";

interface Selection {
  sourceId: string;
  ids: string[];
  multiple: boolean;
  choosingRecipient: boolean;
}

export function canForwardMessage(message: V1Message | undefined) {
  return Boolean(message && !message.recalledAt && !message.hiddenByCurrentUser &&
    message.status !== "sending" && message.status !== "failed");
}

export function useMessageSelection(sourceId: string | null, messages: ReadonlyMap<string, V1Message>) {
  const [state, setState] = useState<Selection | null>(null);
  // Never restore the old recipient dialog after navigating away and back.
  if (state && state.sourceId !== sourceId) setState(null);
  const selection = state?.sourceId === sourceId ? state : null;
  const invalid = selection?.ids.some((id) => !canForwardMessage(messages.get(id)));
  if (selection && invalid) {
    setState(selection.multiple ? {
      ...selection,
      ids: selection.ids.filter((id) => canForwardMessage(messages.get(id))),
      choosingRecipient: false,
    } : null);
  }

  const selectMode = Boolean(selection?.multiple);
  const choosing = Boolean(selection?.choosingRecipient);
  useEffect(() => {
    if (!selectMode || choosing) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape" ||
        document.querySelector('[role="dialog"],[role="menu"],[role="listbox"],dialog[open]')) return;
      event.preventDefault();
      setState(null);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [selectMode, choosing]);

  function startSelection(message: V1Message, multiple: boolean) {
    if (!sourceId || !canForwardMessage(message)) return;
    setState({ sourceId, ids: [message.id], multiple, choosingRecipient: !multiple });
  }

  function toggleSelected(id: string) {
    if (!selection?.multiple || selection.choosingRecipient || !canForwardMessage(messages.get(id))) return;
    const ids = new Set(selection.ids);
    if (!ids.delete(id)) ids.add(id);
    if (ids.size > 20) {
      useEmoteStore.getState().showToast("每次最多转发 20 条消息");
      return;
    }
    // The map follows the visible timeline. Keep that order even if the user starts at the end.
    setState({ ...selection, ids: Array.from(messages.keys()).filter((key) => ids.has(key)) });
  }

  return {
    selectMode, selectedMsgIds: selection?.ids ?? [], startSelection, toggleSelected,
    forward: choosing ? selection : null,
    cancelSelection: () => setState(null),
    chooseRecipient: () => {
      if (selection?.ids.length) setState({ ...selection, choosingRecipient: true });
    },
    closeRecipient: (sent: boolean) => setState((current) => {
      if (current !== selection) return current;
      return sent || !current?.multiple ? null : { ...current, choosingRecipient: false };
    }),
  };
}
