import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnOwnedProcess, stopOwnedProcess, waitForExit } from "../../e2e/support/owned-process.mjs";

test("bounded shutdown escalates an owned process that ignores TERM", { timeout: 5_000 }, async (t) => {
  const child = spawnOwnedProcess(process.execPath, ["-e", 'process.on("SIGTERM",()=>{}); process.send("ready"); setInterval(()=>{},1000)'], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  t.after(() => stopOwnedProcess(child, 20));
  await once(child, "message");
  const started = performance.now();
  await stopOwnedProcess(child, 50);
  assert.ok(performance.now() - started < 2_000);
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  const result = await waitForExit(child);
  assert.equal(result.signal, child.signalCode);
});

test("exit observed before waiting does not hang shutdown", { timeout: 5_000 }, async () => {
  const child = spawnOwnedProcess(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  assert.equal((await waitForExit(child)).code, 0);
  assert.equal((await waitForExit(child)).code, 0);
  await stopOwnedProcess(child, 20);
});

test("spawn failures and unowned process objects are safe", { timeout: 5_000 }, async () => {
  const child = spawnOwnedProcess("/nonexistent-duallane-synthetic-binary", [], { stdio: "ignore" });
  assert.equal((await waitForExit(child)).code, 1);
  await assert.rejects(stopOwnedProcess({ pid: process.pid }), /not owned/);
});

test("default browser entry runs the sole Go supervisor in the process Playwright signals", { timeout: 10_000 }, async (t) => {
  const ownDir = await mkdtemp(path.join(tmpdir(), "duallane-default-supervisor-"));
  t.after(() => rm(ownDir, { recursive: true, force: true }));
  await copyFile(new URL("../../e2e/support/test-server.mjs", import.meta.url), path.join(ownDir, "test-server.mjs"));
  await writeFile(path.join(ownDir, "go-p2p-server.mjs"), `
    import { writeFileSync } from "node:fs";
    writeFileSync("started.json", JSON.stringify({
      pid: process.pid,
      port: process.env.E2E_GO_P2P_API_PORT,
      origin: process.env.E2E_GO_P2P_WEB_ORIGIN,
    }));
  `);

  const child = spawnOwnedProcess(process.execPath, ["test-server.mjs"], {
    cwd: ownDir,
    env: { ...process.env, E2E_API_PORT: "17887", E2E_WEB_PORT: "15173" },
    stdio: "ignore",
  });
  t.after(() => stopOwnedProcess(child, 20));
  assert.equal((await waitForExit(child)).code, 0);
  const started = JSON.parse(await readFile(path.join(ownDir, "started.json"), "utf8"));
  assert.deepEqual(started, { pid: child.pid, port: "17887", origin: "http://127.0.0.1:15173" });
});
