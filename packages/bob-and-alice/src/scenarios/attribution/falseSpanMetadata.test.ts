import { expect, test } from "bun:test";
import type { Device } from "../../harness/device";
import { readFolderName } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  openSharedFolderForBob,
  useScenarioWorld,
} from "../scenarioSetup.testUtils";
import {
  queueAndSendForgedFolderRename,
  requestUpdateIds,
  sentUpdateIds,
  voidReports,
} from "./falseSpan.testUtils";

keepPersistentDeviceBacking(
  "restarts an offline writer, forges queued metadata spans, and inspects voided errors via SQL",
);

const scenario = useScenarioWorld();

/** Each update id a device's sync responses serve it, once per serving. */
function observeServedUpdates(device: Device): string[] {
  const served: string[] = [];
  device.transport.rewriteResponses(
    (request) => request.method === "POST" && request.path.endsWith("/sync"),
    (body) => {
      const updates =
        typeof body === "object" && body !== null && "updates" in body
          ? body.updates
          : [];
      for (const update of Array.isArray(updates) ? updates : []) {
        if (typeof update?.id === "string") served.push(update.id);
      }
      return body;
    },
  );
  return served;
}

/** Each metadata update count a device's listings report for `folderId`. */
function observeListedUpdateCounts(device: Device, folderId: string) {
  const counts: number[] = [];
  device.transport.rewriteResponses(
    (request) =>
      request.method === "POST" && request.path.endsWith("/parent-lanes/query"),
    (body) => {
      const { results } = body as {
        results?: {
          page?: { items?: { id: string; metadataUpdateCount: number }[] };
        }[];
      };
      for (const result of results ?? []) {
        for (const item of result.page?.items ?? []) {
          if (item.id === folderId) counts.push(item.metadataUpdateCount);
        }
      }
      return body;
    },
  );
  return counts;
}

/**
 * Alice shares a folder with Bob, then renames it offline as a modified
 * client that overclaims the rename's span. Bob's device voids the rename.
 */
async function voidedForgedRename() {
  const created = await scenario.create();
  const {
    alice,
    aliceDevice: offline,
    bobDevice: reader,
    folder,
  } = await openSharedFolderForBob(created);
  const served = observeServedUpdates(reader);
  await reader.holdFolder(folder.id);
  expect(await readFolderName(reader, folder.id)).toBe("Shared");

  const { liar, sentBefore } = await queueAndSendForgedFolderRename(
    created,
    alice,
    offline,
    folder.id,
    "Forged",
    (count) => expect(count).toBe(1),
  );
  const [forgedId] = sentUpdateIds(liar, sentBefore);
  if (!forgedId) throw new Error("Expected the forged rename to be sent");
  const metadataSyncPath = liar.transport.history
    .slice(sentBefore)
    .find((exchange) => requestUpdateIds(exchange).includes(forgedId))?.path;
  if (!metadataSyncPath) throw new Error("Expected the rename's sync path");

  for (let pass = 0; pass < 3; pass += 1) {
    expect(await readFolderName(reader, folder.id)).toBe("Shared");
  }
  expect(voidReports(reader)).toBe(1);
  return {
    alice,
    created,
    folder,
    forgedId,
    liar,
    metadataSyncPath,
    reader,
    served,
  };
}

// Folder metadata documents void a false-span update as document content
// does: the reader keeps the folder's earlier name, reports the update once,
// and its own renames still settle and reach the writer. Metadata keeps a
// processed cursor too, so the update is served to the reader only once.
test("a reader voids a false-span folder rename and keeps syncing the folder", async () => {
  const { created, folder, forgedId, liar, reader, served } =
    await voidedForgedRename();
  // Bob never holds the forged rename, so his first rename can tie it on
  // Alice's device; his second is later than both.
  const readerTree = await reader.tree();
  for (const name of ["Bob's draft", "Bob's name"]) {
    expect(await readerTree.renameContainer(folder.id, name)).not.toBeNull();
    await reader.idle();
  }
  expect(await readFolderName(liar, folder.id)).toBe("Bob's name");
  expect(await readFolderName(reader, folder.id)).toBe("Bob's name");
  expect(voidReports(reader)).toBe(1);
  expect(served.filter((id) => id === forgedId)).toHaveLength(1);
  expectNoSecurityIncidents(created);
}, 180_000);

// A container listing counts every update of the folder's metadata, the void
// rename included. The reader's processed cursor counted it too, so a later
// listing that returns the folder owes no read of its metadata.
test("a listing after a voided folder rename owes no further metadata read", async () => {
  const { alice, created, folder, metadataSyncPath, reader } =
    await voidedForgedRename();
  const listed = observeListedUpdateCounts(reader, folder.id);
  const from = reader.transport.history.length;
  // A write into the folder touches its row without editing its metadata.
  await created.createDocument(alice, folder, "Touch");
  for (let pass = 0; pass < 3; pass += 1) {
    expect(await readFolderName(reader, folder.id)).toBe("Shared");
  }
  expect(listed.length).toBeGreaterThan(0);
  expect(
    reader.transport.history
      .slice(from)
      .filter(({ path }) => path === metadataSyncPath),
  ).toEqual([]);
  expect(voidReports(reader)).toBe(1);
  expectNoSecurityIncidents(created);
}, 180_000);
