type Preferences = Record<string, unknown>;
type PreferenceView = { userPreferences: Preferences; pinnedConversationIds: string[] };
type Conversation = { kind: string; pinnedMessageIds: string[] };
type View<C extends Conversation> = PreferenceView & {
  currentUser: { id: string } | null;
  sessionEpoch: number;
  isPreviewMode?: boolean;
  conversations: Record<string, C>;
};
type PinApi = {
  pinMessage: (conversationId: string, messageId: string) => Promise<{ pinned: boolean }>;
  unpinMessage: (conversationId: string, messageId: string) => Promise<{ pinned: boolean }>;
  savePreferences: (preferences: Preferences) => Promise<{ saved: boolean }>;
};
type MessageWrite = {
  conversationId: string;
  messageId: string;
  confirmed: string[];
  desired: boolean;
  receipt: number;
  finished: Promise<void>;
};
type PreferenceWrite = {
  patch: Preferences;
  pin?: { id: string; enabled: boolean };
  cancelled?: boolean;
  resolve: (saved: boolean) => void;
};
type PreferenceQueue = {
  confirmed: PreferenceView;
  displayed: Preferences;
  writes: PreferenceWrite[];
};

// Restore only this ID, retaining pins that arrived while the request was in flight.
function withPin(ids: string[], id: string, enabled: boolean, before?: string[]) {
  if (enabled === ids.includes(id)) return ids;
  if (!enabled) return ids.filter((item) => item !== id);
  if (!before?.includes(id)) return [id, ...ids];
  const anchor = before.slice(before.indexOf(id) + 1).find((item) => ids.includes(item));
  const at = anchor ? ids.indexOf(anchor) : ids.length;
  return [...ids.slice(0, at), id, ...ids.slice(at)];
}

export function visiblePreferences(view: PreferenceView, conversations: Record<string, Conversation>): PreferenceView {
  const pinnedConversationIds = [...new Set(view.pinnedConversationIds)].filter((id) =>
    Object.hasOwn(conversations, id) && conversations[id].kind !== "saved"
  );
  const userPreferences = Array.isArray(view.userPreferences.pinnedConversationIds) || pinnedConversationIds.length
    ? { ...view.userPreferences, pinnedConversationIds }
    : view.userPreferences;
  return { userPreferences, pinnedConversationIds };
}

export function createPinWrites<C extends Conversation>(
  get: () => View<C>,
  set: (patch: Partial<PreferenceView & { conversations: Record<string, C> }>) => void,
  api: PinApi,
  feedback: (message: string) => void,
  onCommit?: () => void,
) {
  const messages = new Map<string, MessageWrite>();
  const receipts = new Map<string, { conversationId: string; seq: number }>();
  let preferences: PreferenceQueue | undefined;
  let epoch = -1;
  let owner: string | undefined;

  function reset() {
    messages.clear();
    receipts.clear();
    for (const write of preferences?.writes || []) write.resolve(false);
    preferences = undefined;
  }

  function current() {
    const state = get();
    if (epoch !== state.sessionEpoch || owner !== state.currentUser?.id) {
      reset();
      epoch = state.sessionEpoch;
      owner = state.currentUser?.id;
    }
    return state;
  }

  function forget(conversationId: string) {
    for (const [key, task] of messages) if (task.conversationId === conversationId) messages.delete(key);
    for (const [key, entry] of receipts) if (entry.conversationId === conversationId) receipts.delete(key);
    if (!preferences) return;
    const base = preferences.confirmed;
    preferences.confirmed = applyPreference(base, { patch: {}, pin: { id: conversationId, enabled: false } });
    for (const write of preferences.writes) {
      if (write.pin?.id === conversationId) write.cancelled = true;
      if (Array.isArray(write.patch.pinnedConversationIds)) {
        write.patch = { ...write.patch, pinnedConversationIds: write.patch.pinnedConversationIds.filter((id) => id !== conversationId) };
      }
    }
  }

  function displayMessage(id: string, messageId: string, enabled: boolean, before?: string[]) {
    const { conversations } = get();
    const conv = conversations[id];
    if (!conv) return;
    const pinnedMessageIds = withPin(conv.pinnedMessageIds, messageId, enabled, before);
    if (pinnedMessageIds !== conv.pinnedMessageIds) {
      set({ conversations: { ...conversations, [id]: { ...conv, pinnedMessageIds } } });
    }
  }

  function receive(conversationId: string, messageId: string, enabled: boolean, seq: number) {
    const conv = current().conversations[conversationId];
    if (!conv || !messageId) return;
    const key = JSON.stringify([conversationId, messageId]);
    if (Number.isSafeInteger(seq) && seq > 0) {
      if (seq <= (receipts.get(key)?.seq || 0)) return;
      receipts.set(key, { conversationId, seq });
      if (receipts.size > 2000) receipts.delete(receipts.keys().next().value!);
    }
    const pending = messages.get(key);
    if (pending) {
      const confirmed = withPin(pending.confirmed, messageId, enabled);
      // A delayed echo of a previous successful tap isn't a new server change.
      if (confirmed !== pending.confirmed) pending.receipt++;
      pending.confirmed = confirmed;
    } else {
      displayMessage(conversationId, messageId, enabled);
    }
    onCommit?.();
  }

  async function sendMessagePin(key: string, task: MessageWrite) {
    const { conversationId, messageId } = task;
    while (true) {
      const { desired, receipt } = task;
      let result: { pinned: boolean } | undefined;
      let status: number | undefined;
      try {
        const response = await (desired ? api.pinMessage(conversationId, messageId) : api.unpinMessage(conversationId, messageId));
        if (typeof response?.pinned === "boolean") result = response;
      } catch (error) {
        status = (error as { status?: number })?.status;
      }
      if (!current().conversations[conversationId] || messages.get(key) !== task) return;
      if (result && task.receipt === receipt) {
        task.confirmed = withPin(task.confirmed, messageId, result.pinned);
      }
      // A later tap is an absolute intent. Serialize it even after an ambiguous network failure.
      if (task.desired !== desired) continue;
      messages.delete(key);
      const confirmed = task.confirmed.includes(messageId);
      displayMessage(conversationId, messageId, confirmed, task.confirmed);
      if (confirmed !== desired && (!result || result.pinned !== desired)) {
        const action = desired ? "置顶消息" : "取消消息置顶";
        feedback(status === 403 ? "没有权限" + action : status === 404 ? "消息不存在或已不可见" : action + "失败，请稍后重试");
      }
      onCommit?.();
      return;
    }
  }

  async function togglePinMessage(conversationId: string, messageId: string) {
    const state = current();
    const conv = state.conversations[conversationId];
    if (!state.currentUser || !conv || !messageId) return;
    const key = JSON.stringify([conversationId, messageId]);
    const desired = !conv.pinnedMessageIds.includes(messageId);
    const pending = messages.get(key);
    if (pending) {
      pending.desired = desired;
      displayMessage(conversationId, messageId, desired);
      return pending.finished;
    }
    if (state.isPreviewMode) return displayMessage(conversationId, messageId, desired);
    const task: MessageWrite = {
      conversationId, messageId, desired, confirmed: conv.pinnedMessageIds, receipt: 0, finished: Promise.resolve(),
    };
    messages.set(key, task);
    displayMessage(conversationId, messageId, desired);
    task.finished = sendMessagePin(key, task);
    return task.finished;
  }

  function applyPreference(
    base: PreferenceView, write: Pick<PreferenceWrite, "patch" | "pin" | "cancelled">, conversations = get().conversations,
  ): PreferenceView {
    if (write.cancelled) return base;
    const { patch, pin } = write;
    const ids = pin ? withPin(base.pinnedConversationIds, pin.id, pin.enabled)
      : Array.isArray(patch.pinnedConversationIds) ? patch.pinnedConversationIds.map(String) : base.pinnedConversationIds;
    const userPreferences = { ...base.userPreferences, ...patch };
    if (pin) userPreferences.pinnedConversationIds = ids;
    return visiblePreferences({ userPreferences, pinnedConversationIds: ids }, conversations);
  }

  function optimistic(queue: PreferenceQueue, conversations = get().conversations) {
    const view = queue.writes.reduce((base, write) => applyPreference(base, write, conversations), queue.confirmed);
    queue.displayed = view.userPreferences;
    return view;
  }

  // The server replaces the entire preferences document. Rebuild each PUT from
  // confirmed fields and just that intent, never from all optimistic changes.
  async function save(queue: PreferenceQueue) {
    while (queue.writes.length && preferences === queue) {
      const write = queue.writes[0];
      const next = applyPreference(queue.confirmed, write);
      let saved = false;
      if (!write.cancelled) {
        try {
          saved = (await api.savePreferences(next.userPreferences))?.saved === true;
        } catch {
          // The caller receives false and can keep its editor open.
        }
      }
      const state = current();
      if (preferences !== queue) return;
      if (saved && !write.cancelled) queue.confirmed = applyPreference(queue.confirmed, write);
      if (state.userPreferences !== queue.displayed) {
        for (const [key, value] of Object.entries(state.userPreferences)) {
          if (key !== "pinnedConversationIds" && value !== queue.displayed[key]) {
            queue.confirmed = applyPreference(queue.confirmed, { patch: { [key]: value } });
          }
        }
      }
      queue.writes.shift();
      if (!queue.writes.length) preferences = undefined;
      set(optimistic(queue));
      write.resolve(saved && !write.cancelled);
      if (!saved && !write.cancelled) {
        feedback(write.pin ? "会话置顶设置保存失败，请稍后重试" : "偏好设置保存失败，请稍后重试");
      }
      onCommit?.();
    }
  }

  function enqueue(patch: Preferences, pin?: PreferenceWrite["pin"]): Promise<boolean> {
    const state = current();
    if (!state.currentUser) return Promise.resolve(false);
    if (state.isPreviewMode) {
      set(applyPreference(state, { patch, pin }));
      return Promise.resolve(true);
    }
    const queue: PreferenceQueue = preferences ??= {
      confirmed: visiblePreferences(state, state.conversations), displayed: state.userPreferences, writes: [],
    };
    return new Promise((resolve) => {
      queue.writes.push({ patch, pin, resolve });
      set(optimistic(queue));
      if (queue.writes.length === 1) void save(queue);
    });
  }

  async function togglePinConversation(id: string) {
    const state = current();
    const conv = state.conversations[id];
    if (!conv || conv.kind === "saved") return;
    await enqueue({}, { id, enabled: !state.pinnedConversationIds.includes(id) });
  }

  function capture() {
    const { conversations, userPreferences } = current();
    const confirmed = new Map([...messages.values()].map((task) => [task, task.confirmed]));
    return { conversations, userPreferences, confirmed, preferences: preferences?.confirmed };
  }

  function reconcile(
    baseline: ReturnType<typeof capture> | undefined, conversations: Record<string, C>, incoming: PreferenceView,
  ) {
    if (!baseline) return visiblePreferences(incoming, conversations);
    const state = current();
    for (const [id, conv] of Object.entries(conversations)) {
      const latest = state.conversations[id]?.pinnedMessageIds;
      if (latest && latest !== baseline.conversations[id]?.pinnedMessageIds) {
        conversations[id] = { ...conv, pinnedMessageIds: latest };
      }
    }
    // A refresh may contain changes from another device. Reapply only still-pending intent.
    for (const task of messages.values()) {
      const { conversationId, messageId } = task;
      const conv = conversations[conversationId];
      if (!conv || conv.pinnedMessageIds === state.conversations[conversationId]?.pinnedMessageIds) continue;
      if (task.confirmed === baseline.confirmed.get(task)) task.confirmed = conv.pinnedMessageIds;
      const pinnedMessageIds = withPin(conv.pinnedMessageIds, messageId, task.desired);
      conversations[conversationId] = { ...conv, pinnedMessageIds };
    }
    if (preferences && preferences.confirmed === baseline.preferences) {
      preferences.confirmed = visiblePreferences(incoming, conversations);
      return optimistic(preferences, conversations);
    }
    const changed = preferences || state.userPreferences !== baseline.userPreferences;
    return visiblePreferences(changed ? state : incoming, conversations);
  }

  function confirmedShell() {
    const state = current();
    const conversations = messages.size ? { ...state.conversations } : state.conversations;
    for (const { conversationId, messageId, confirmed } of messages.values()) {
      const conv = conversations[conversationId];
      if (!conv) continue;
      const pinnedMessageIds = withPin(conv.pinnedMessageIds, messageId, confirmed.includes(messageId), confirmed);
      conversations[conversationId] = { ...conv, pinnedMessageIds };
    }
    return { conversations, ...visiblePreferences(preferences?.confirmed || state, conversations) };
  }

  return {
    togglePinMessage, togglePinConversation, updateUserPreferences: (patch: Preferences) => enqueue(patch),
    receive, forget, reset, capture, reconcile, confirmedShell,
  };
}
