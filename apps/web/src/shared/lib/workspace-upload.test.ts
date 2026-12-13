import { afterEach, describe, expect, it, vi } from "vitest";
import { apiV1 } from "./api-v1";

const reserved = {
  status: "reserved",
  upload: { id: "up", mode: "chunked", partSize: 3, partCount: 2 },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Workspace upload boundaries", () => {
  it("rejects an over-quota reservation before reading or sending any file bytes", async () => {
    const file = new File(["abcde"], "memo.txt");
    const read = vi.spyOn(file, "arrayBuffer");
    const slice = vi.spyOn(file, "slice");
    const request = vi.fn().mockResolvedValue(Response.json({ status: "rejected" }));
    vi.stubGlobal("fetch", request);
    await expect(apiV1.uploadWorkspaceFile("group", file)).rejects.toMatchObject({
      code: "quota.insufficient",
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(slice).not.toHaveBeenCalled();
  });

  it("reads only the current part, verifies its digest and completes after the final short part", async () => {
    const file = new File(["abcde"], "memo.txt");
    const read = vi.spyOn(file, "arrayBuffer");
    const parts: { text: string; digest: string | null }[] = [];
    const request = vi.fn(async (input: string, init: RequestInit) => {
      if (input.endsWith("/reserve")) return Response.json(reserved);
      if (input.endsWith("/complete")) return Response.json({ attachment: { id: "att" } });
      parts.push({
        text: new TextDecoder().decode(init.body as ArrayBuffer),
        digest: new Headers(init.headers).get("X-Content-SHA256"),
      });
      return Response.json({});
    });
    vi.stubGlobal("fetch", request);
    await expect(apiV1.uploadWorkspaceFile("group", file)).resolves.toMatchObject({ id: "att" });
    expect(request.mock.calls.map(([path]) => path.split("/uploads/")[1])).toEqual([
      "reserve", "up/parts/1", "up/parts/2", "up/complete",
    ]);
    expect(parts.map((p) => p.text)).toEqual(["abc", "de"]);
    expect(parts[0].digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(read).not.toHaveBeenCalled();
  });

  it("stops reading, transferring and completing when the originating session ends", async () => {
    const controller = new AbortController();
    const file = new File(["abcde"], "memo.txt");
    const slice = vi.spyOn(file, "slice");
    const request = vi.fn(async (input: string, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal);
      if (input.endsWith("/reserve")) return Response.json(reserved);
      controller.abort();
      return Response.json({});
    });
    vi.stubGlobal("fetch", request);
    await expect(apiV1.uploadWorkspaceFile("group", file, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(slice).toHaveBeenCalledTimes(1);
  });

  it("passes a single file directly to fetch without allocating a second copy", async () => {
    const file = new File(["abcde"], "memo.txt");
    const read = vi.spyOn(file, "arrayBuffer");
    const request = vi.fn(async (input: string) => Response.json(input.endsWith("/reserve")
      ? { upload: { id: "up", mode: "single", partCount: 1 } }
      : { attachment: { id: "att" } }
    ));
    vi.stubGlobal("fetch", request);
    await apiV1.uploadWorkspaceFile("group", file);
    expect(request).toHaveBeenLastCalledWith(
      "/api/workspace/files/uploads/up/content", expect.objectContaining({ body: file })
    );
    expect(read).not.toHaveBeenCalled();
  });
});
