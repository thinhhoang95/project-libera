// create-file with an operationId is idempotent (a lost response can be retried or looked up), and a create that
// fails after the working copy was written takes that copy back. Real hosts and the real server.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { HostStore } from "../../electron/collab/core/store";
import { ControlRoutes, type FileOpRequest, type FileOpResult } from "../../src/lib/collab/local-api";
import { shareNotebook, startPeer, type P2Peer } from "./support/p2-peers";
import { startServerProcess } from "./support/server-process";

test("create-file with an operationId", { timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "libera-host-create-idem-"));
  const server = await startServerProcess();
  const peers: P2Peer[] = [];
  try {
    const alice = await startPeer(root, "Alice", server);
    peers.push(alice);
    const projectId = await shareNotebook(alice, "Shared", { "notes.md": "Hello.\n" });
    const create = (request: Partial<FileOpRequest> & { path: string }) => alice.call<FileOpResult>("POST", ControlRoutes.files(projectId), { op: "create-file", content: "", ...request });
    const lookup = (id: string) => alice.call<FileOpResult | null>("GET", ControlRoutes.fileOperation(projectId, id));
    const listing = async () => (await alice.call<{ entries: Array<{ path: string; fileId?: string }> }>("GET", ControlRoutes.fileEntries(projectId))).body.entries;
    const named = async (name: string) => (await listing()).filter((entry) => entry.path.endsWith(`/${name}`) || entry.path === name);
    const onDisk = (name: string) => existsSync(path.join(alice.library, "Shared", name));

    await t.test("the same operationId twice creates one file and answers alike", async () => {
      assert.equal((await lookup("op-one")).body, null, "nothing before the create");
      const first = await create({ path: "a.md", operationId: "op-one" });
      assert.equal(first.status, 200);
      const again = await create({ path: "a.md", operationId: "op-one" });
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, first.body);
      // Even asked for another path: the id names the operation.
      const elsewhere = await create({ path: "elsewhere.md", operationId: "op-one" });
      assert.deepEqual(elsewhere.body, first.body);
      assert.equal((await named("a.md")).length, 1);
      assert.equal((await named("elsewhere.md")).length, 0);
      assert.deepEqual((await lookup("op-one")).body, first.body);
      assert.equal(onDisk("a.md"), true);
    });

    await t.test("different ids create different files; a request without an id always creates", async () => {
      const one = await create({ path: "b.md", operationId: "op-b" });
      const two = await create({ path: "c.md", operationId: "op-c" });
      assert.notEqual(one.body.fileId, two.body.fileId);
      assert.equal((await create({ path: "b.md" })).status, 409, "no id: a plain create conflicts as before");
      assert.equal((await lookup("op-unknown")).body, null);
    });

    await t.test("an invalid operationId is refused", async () => {
      assert.equal((await create({ path: "d.md", operationId: "has space" })).status, 400);
      assert.equal((await create({ path: "d.md", operationId: "x".repeat(129) })).status, 400);
      assert.equal((await create({ path: "d.md", operationId: 5 as unknown as string })).status, 400);
    });

    await t.test("a receipt whose file is gone does not answer", async () => {
      assert.equal((await create({ path: "gone.md", operationId: "op-gone" })).status, 200);
      const deleted = await alice.call("POST", ControlRoutes.files(projectId), { op: "delete", path: "gone.md" });
      assert.equal(deleted.status, 200);
      assert.equal((await lookup("op-gone")).body, null);
    });

    await t.test("a failure after the working copy was written leaves no stray file", async () => {
      const store = alice.app.runtime.host.store as unknown as { upsertDoc: (doc: unknown) => void };
      const original = store.upsertDoc;
      store.upsertDoc = () => { throw new Error("injected: the local record could not be saved"); };
      let failed: { status: number };
      try { failed = await create({ path: "stray.md", operationId: "op-stray" }); } finally { store.upsertDoc = original; }
      assert.ok(failed.status >= 400, "the create reports failure");
      assert.equal(onDisk("stray.md"), false, "the empty working copy was taken back");
      assert.equal((await named("stray.md")).length, 0);
      assert.equal((await lookup("op-stray")).body, null);
      // The scanner has nothing to import, and the retry works.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal((await named("stray.md")).length, 0);
      const retry = await create({ path: "stray.md", operationId: "op-stray" });
      assert.equal(retry.status, 200);
      assert.equal((await named("stray.md")).length, 1);
      assert.equal(onDisk("stray.md"), true);
    });
  } finally {
    for (const peer of peers) await peer.close().catch(() => undefined);
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the receipt store survives a restart, expires after a week and is pruned on write", () => {
  const root = mkdtempSync(path.join(tmpdir(), "libera-host-receipts-"));
  const file = path.join(root, "host.sqlite");
  let now = 1_000_000;
  try {
    const first = new HostStore({ path: file, now: () => now });
    first.putFileOpReceipt("prj_1", "op-1", { fileId: "fil_1", paths: ["Shared/a.md"] });
    first.close();
    const second = new HostStore({ path: file, now: () => now });
    assert.deepEqual(second.fileOpReceipt("prj_1", "op-1"), { fileId: "fil_1", paths: ["Shared/a.md"] });
    assert.equal(second.fileOpReceipt("prj_2", "op-1"), null, "scoped to its project");
    now += HostStore.FILE_OP_RECEIPT_TTL_MS + 1;
    assert.equal(second.fileOpReceipt("prj_1", "op-1"), null, "expired");
    second.putFileOpReceipt("prj_1", "op-2", { fileId: "fil_2", paths: ["Shared/b.md"] });
    second.close();
    const third = new HostStore({ path: file, now: () => now });
    assert.equal(third.fileOpReceipt("prj_1", "op-2")?.fileId, "fil_2");
    third.putFileOpReceipt("prj_1", "op-1", { fileId: "fil_3", paths: [] });
    assert.equal(third.fileOpReceipt("prj_1", "op-1")?.fileId, "fil_3", "an expired id can be used again");
    third.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
