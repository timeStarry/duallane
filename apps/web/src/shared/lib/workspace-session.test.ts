import { afterEach, describe, expect, it, vi } from "vitest";
import { apiV1 } from "./api-v1";
import {
  announceWorkspaceSession,
  captureWorkspaceOwner,
  confirmWorkspaceReconnect,
  observeWorkspaceSession,
} from "./workspace-session";

const header = "X-DualLane-Expected-User";
const owner = { userId: "成员 A", epoch: 1 };
const next = { userId: "成员 B", epoch: 2 };
let stop: (() => void) | undefined;

function fixture() {
  const browser = new EventTarget();
  const document = new EventTarget();
  const revisions = new Map<string, string>();
  const signals: string[] = [];
  const send = vi.fn((message: string) => { signals.push(message); });
  const close = vi.fn();
  let receive!: (message: string) => void;
  class Channel {
    onmessage?: (event: { data: string }) => void;
    constructor() {
      receive = (message) => this.onmessage?.({ data: message });
    }
    postMessage = send;
    close = close;
  }
  const localStorage = {
    getItem: (key: string) => revisions.get(key) ?? null,
    setItem: (key: string, value: string) => { revisions.set(key, value); },
  };
  vi.stubGlobal("window", Object.assign(browser, { BroadcastChannel: Channel, localStorage }));
  vi.stubGlobal("document", document);
  let actor: typeof owner | null = owner;
  const verify = vi.fn<(userId: string) => Promise<boolean>>(async () => true);
  const invalidate = vi.fn<(offline: boolean) => void>(() => { actor = null; });
  stop = observeWorkspaceSession({ current: () => actor, verify, invalidate });
  const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    async () => Response.json({ ok: true })
  );
  vi.stubGlobal("fetch", request);
  const headers = () => request.mock.calls.map(([, init]) => new Headers(init.headers));
  return {
    verify, invalidate, revisions, signals, receive, send, close, document, localStorage,
    request, headers, setActor: (value: typeof actor) => { actor = value; },
  };
}

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Workspace browser session ownership", () => {
  it("broadcasts only a revision and deduplicates delivery from both browser channels", async () => {
    const view = fixture();
    announceWorkspaceSession();
    expect(view.signals).toHaveLength(1);
    expect(view.signals[0]).toMatch(/^[\da-f-]+$/);
    const [key] = view.revisions.keys();
    expect(view.revisions.get(key)).toBe(view.signals[0]);
    view.revisions.set(key, "next-revision");
    view.receive("next-revision");
    view.document.dispatchEvent(new Event("visibilitychange"));
    await expect(captureWorkspaceOwner()?.ready).resolves.toBe(true);
    expect(view.verify).toHaveBeenCalledExactlyOnceWith(owner.userId);
    expect(view.invalidate).not.toHaveBeenCalled();
    stop?.();
    stop = undefined;
    expect(view.close).toHaveBeenCalledTimes(1);
    view.receive("retired");
    expect(view.verify).toHaveBeenCalledTimes(1);
    expect(captureWorkspaceOwner()).toBeUndefined();
  });

  it("protects both API families without claiming an identity on public requests", async () => {
    const view = fixture();
    await apiV1.getHealth();
    await apiV1.getBootstrap();
    await apiV1.sendLoginEmailCode("user@example.test");
    await apiV1.getBootstrap(owner.userId);
    await apiV1.sync(1);
    await apiV1.sendMessage("group", "text");
    await apiV1.logout(owner.userId);
    const expected = encodeURIComponent(owner.userId);
    expect(view.headers().map((h) => h.get(header))).toEqual([
      null, null, null, expected, expected, expected, expected,
    ]);
    for (const headers of view.headers()) expect(headers.has("X-Workspace-User-ID")).toBe(false);
    expect(view.signals).toHaveLength(1);
  });

  it("keeps an offline view on ordinary reconnect but blocks writes after a cookie-change signal", async () => {
    const view = fixture();
    view.verify.mockRejectedValue(new TypeError("offline"));
    await expect(confirmWorkspaceReconnect()).resolves.toBe(false);
    expect(view.invalidate).not.toHaveBeenCalled();
    view.receive("cookie-changed");
    await expect(apiV1.sendMessage("group", "old")).rejects.toMatchObject({ status: 401 });
    expect(view.invalidate).toHaveBeenCalledExactlyOnceWith(true);
    await expect(apiV1.sendMessage("group", "old")).rejects.toMatchObject({ status: 401 });
    expect(view.request).not.toHaveBeenCalled();
    expect(view.signals).toEqual([]);
  });

  it("distinguishes a verified cross-tab identity rejection from ordinary expiry", async () => {
    const view = fixture();
    view.verify.mockResolvedValue(false);
    view.receive("new-session");
    await expect(captureWorkspaceOwner()?.ready).resolves.toBe(false);
    expect(view.invalidate).toHaveBeenCalledExactlyOnceWith(false, true);
  });

  it("checks a concurrent sign-in before using a delayed bootstrap result", async () => {
    const view = fixture();
    view.setActor(null);
    view.receive("cookie-changed");
    view.setActor(owner);
    view.verify.mockResolvedValue(false);
    announceWorkspaceSession();
    await expect(apiV1.sendMessage("group", "old")).rejects.toMatchObject({ status: 401 });
    expect(view.invalidate).toHaveBeenCalledExactlyOnceWith(false);
    expect(view.request).not.toHaveBeenCalled();
  });

  it.each([200, 401])("discards a delayed %i without changing the replacement account", async (status) => {
    const view = fixture();
    let release!: (value: Response) => void;
    view.request.mockReturnValueOnce(new Promise<Response>((resolve) => { release = resolve; }));
    const outgoing = apiV1.sendMessage("group", "old");
    view.setActor(next);
    release(Response.json({ ok: status === 200 }, { status }));
    await expect(outgoing).rejects.toMatchObject({ status: 401 });
    expect(view.invalidate).not.toHaveBeenCalled();
    expect(view.signals).toEqual([]);
    await apiV1.sendMessage("group", "new");
    expect(view.headers().map((h) => h.get(header))).toEqual([
      encodeURIComponent(owner.userId), encodeURIComponent(next.userId),
    ]);
  });

  it("expires only the current tab on a definitive 401, without rebroadcasting it", async () => {
    const view = fixture();
    view.request.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await expect(apiV1.sync(1)).rejects.toMatchObject({ status: 401 });
    expect(view.invalidate).toHaveBeenCalledExactlyOnceWith(false);
    expect(view.signals).toEqual([]);
  });

  it("stops a reserved upload when the account changes during a file read", async () => {
    const view = fixture();
    view.request.mockResolvedValueOnce(Response.json({
      status: "reserved", upload: { id: "up", mode: "chunked", partSize: 3, partCount: 2 },
    }));
    const file = new File(["abcdef"], "memo.txt");
    vi.spyOn(file, "slice").mockImplementation(() => {
      view.setActor(next);
      return new Blob(["abc"]);
    });
    await expect(apiV1.uploadWorkspaceFile("group", file)).rejects.toMatchObject({ status: 401 });
    expect(view.request).toHaveBeenCalledTimes(1);
    expect(view.headers()[0].get(header)).toBe(encodeURIComponent(owner.userId));
  });

  it("tolerates restricted notification channels and still binds the HTTP actor", async () => {
    const view = fixture();
    vi.spyOn(view.localStorage, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    view.send.mockImplementation(() => { throw new Error("blocked"); });
    expect(() => announceWorkspaceSession()).not.toThrow();
    await apiV1.sync(1);
    expect(view.headers()[0].get(header)).toBe(encodeURIComponent(owner.userId));
  });
});
