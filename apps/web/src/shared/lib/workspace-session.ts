const CHANGE_KEY = "duallane:workspace-session-change:v1";

interface Identity {
  userId: string;
  epoch: number;
}

interface SessionHooks {
  current: () => Identity | null;
  verify: (userId: string) => Promise<boolean | "unavailable">;
  invalidate: (offline: boolean, accountChanged?: boolean) => void;
}

interface RequestOwner {
  userId: string;
  ready?: Promise<boolean>;
  current: () => boolean;
  expire: () => void;
}

interface SessionMonitor {
  capture: () => RequestOwner | null;
  announce: () => void;
  reconnect: () => Promise<boolean>;
}

let monitor: SessionMonitor | undefined;

function revision(): string | null {
  try {
    return window.localStorage.getItem(CHANGE_KEY);
  } catch {
    return null;
  }
}

// The signal carries only a random revision. It is a request to recheck the
// cookie with the server. It cannot establish an identity or grant access.
export function observeWorkspaceSession(hooks: SessionHooks) {
  let seen = revision();
  let active = true;
  let changedDuringSignIn = false;
  let pending: { actor: Identity; promise: Promise<boolean> } | undefined;
  let channel: BroadcastChannel | undefined;
  try {
    channel = new window.BroadcastChannel(CHANGE_KEY);
  } catch {
    // Storage events still cover browsers without BroadcastChannel.
  }
  const current = (actor: Identity) => {
    const now = hooks.current();
    return active && now?.userId === actor.userId && now.epoch === actor.epoch;
  };
  function check(actor: Identity, reason: "reconnect" | "resume" | "otherTab"): Promise<boolean> {
    if (reason === "reconnect" && pending && current(pending.actor)) return pending.promise;
    const promise = hooks.verify(actor.userId).then(
      (same) => {
        if (!current(actor) || pending?.promise !== promise) return false;
        if (same === true) return true;
        // A server expiry or feature outage alone cannot establish that
        // someone explicitly signed out or switched accounts in another tab.
        if (reason === "otherTab" && same === false) hooks.invalidate(false, true);
        else hooks.invalidate(false);
        return false;
      },
      () => {
        // An ordinary reconnect can fail offline and keep the confirmed view.
        // An explicit cookie-change signal requires fresh proof before reuse.
        if (reason !== "reconnect" && current(actor) && pending?.promise === promise) hooks.invalidate(true);
        return false;
      }
    ).finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
    pending = { actor, promise };
    return promise;
  }
  function observe(next: unknown) {
    if (!active || typeof next !== "string" || !next || next === seen) return;
    seen = next;
    const actor = hooks.current();
    if (actor) void check(actor, "otherTab");
    else changedDuringSignIn = true;
  }
  function syncRevision() {
    observe(revision());
  }
  function storageChanged(event: StorageEvent) {
    if (event.key === CHANGE_KEY) syncRevision();
  }
  function resumed(event: PageTransitionEvent) {
    if (!event.persisted) return;
    const actor = hooks.current();
    if (actor) void check(actor, "resume");
  }

  if (channel) channel.onmessage = (event) => observe(event.data);
  window.addEventListener("storage", storageChanged);
  window.addEventListener("pageshow", resumed);
  document.addEventListener("visibilitychange", syncRevision);
  const bound: SessionMonitor = {
    capture() {
      syncRevision();
      const actor = hooks.current();
      if (!actor) return null;
      return {
        userId: actor.userId,
        ready: pending && current(pending.actor) ? pending.promise : undefined,
        current: () => current(actor),
        expire: () => { if (current(actor)) hooks.invalidate(false); },
      };
    },
    announce() {
      // A stale bootstrap may finish just after another tab has signed in.
      // Queue the check before any request can use the restored UI state.
      const actor = hooks.current();
      if (actor && changedDuringSignIn) {
        changedDuringSignIn = false;
        void check(actor, "resume");
      }
      const next = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
      seen = next;
      try {
        window.localStorage.setItem(CHANGE_KEY, next);
      } catch {
        // A storage restriction does not prevent the in-memory channel.
      }
      try {
        channel?.postMessage(next);
      } catch {
        // Browser policy may block either channel independently.
      }
    },
    reconnect() {
      syncRevision();
      const actor = hooks.current();
      return actor ? check(actor, "reconnect") : Promise.resolve(false);
    },
  };
  monitor = bound;
  return () => {
    active = false;
    if (monitor === bound) monitor = undefined;
    channel?.close();
    window.removeEventListener("storage", storageChanged);
    window.removeEventListener("pageshow", resumed);
    document.removeEventListener("visibilitychange", syncRevision);
  };
}

export function announceWorkspaceSession() {
  monitor?.announce();
}

// A null owner means this browser has already signed out. No monitor is
// installed by the standalone client and server-rendered component tests.
export function captureWorkspaceOwner() {
  return monitor?.capture();
}

export function confirmWorkspaceReconnect() {
  return monitor?.reconnect() ?? Promise.resolve(true);
}
