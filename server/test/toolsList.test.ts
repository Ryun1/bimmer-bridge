// The whole tools/list answer (names, order, titles, descriptions, schemas, annotations) against a
// committed file, with every optional tool registered: what a client sees changes only on purpose.
// After a meant change: `npx vitest run -u test/toolsList.test.ts`, and read the file's diff.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, onTestFinished } from "vitest";
import { buildServer } from "../src/server.js";
import type { EdiabasBackend } from "../src/backend.js";
import { PolicyGuard } from "../src/policy.js";
import { SnapshotStore } from "../src/snapshotStore.js";

it("tools/list is exactly the committed answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tools-list-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const server = buildServer({
    ediabas: {} as EdiabasBackend,
    nativeHealth: () => Promise.reject(new Error("tools/list asks no health")),
    policy: PolicyGuard.load(),
    audit: { record: async () => {} },
    log: () => {},
    snapshots: new SnapshotStore(join(dir, "sessions")),
    capturesDir: join(dir, "captures"),
    dataDir: dir,
    obd: { dataDir: dir, capturesDir: join(dir, "captures"), reader: { kind: "spp", path: "/dev/cu.OBDII" }, bleHelperPath: "/nonexistent/obd-ble" },
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  const answer = await client.listTools();
  await client.close();
  expect(answer.nextCursor).toBeUndefined();
  await expect(`${JSON.stringify(answer.tools, null, 2)}\n`).toMatchFileSnapshot("data/tools-list.json");
});
