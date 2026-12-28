import { expect, test } from "bun:test";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { fakeWorkflowEngine } from "../engineWorkflowFake.testFixtures";
import { createEngineDocumentLinks } from "./engineDocumentLinks";

/**
 * The document links over an engine whose copy of the note still `isAsShown`, or
 * that the sync has registered since as `server-1`.
 */
function linksOver(isAsShown: boolean) {
  const fake = fakeWorkflowEngine({
    describe: () => ({
      canStartExclusive: true,
      canStartForegroundConcurrent: true,
    }),
  });
  const commands: EngineClientCommand[] = [];
  const client: EngineClient = {
    ...fake.client,
    dispatch(command: EngineClientCommand) {
      commands.push(command);
      if (command.method === "deleteDocument") {
        return Promise.resolve({
          kind: "documentDeleted",
          result: {
            deleted: isAsShown || command.onlyIf === undefined,
            failedBlobKeys: [],
            localId: command.localId,
            purgedBlobCount: 0,
          },
        });
      }
      if (command.method === "purgeDocument") {
        return Promise.resolve({
          kind: "documentPurged",
          result: {
            deleted: true,
            documentId: "server-1",
            mode: "local",
            purgedAt: "2026-12-20T00:00:00.000Z",
            reclaimedBlobStorageKeys: [],
          },
        });
      }
      return fake.client.dispatch(command);
    },
  };
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "http://localhost:3001",
  });
  return { commands, links: createEngineDocumentLinks(client, tearleads) };
}

const neverSent = {
  accessStateHash: null,
  containerId: "trash",
  documentId: null,
  documentKind: "note",
  icon: null,
  id: "note-1",
  title: "Note",
  updatedAt: "2026-12-20T00:00:00.000Z",
} as const;

test("a note that was never sent is deleted here only", async () => {
  const { commands, links } = linksOver(true);
  const purged = await links.purgeDocument({ note: neverSent });
  expect(purged?.documentId).toBe("note-1");
  expect(commands).toEqual([
    {
      force: true,
      localId: "note-1",
      method: "deleteDocument",
      onlyIf: "never-sent",
      purgeBlobs: true,
    },
  ]);
});

test("a note that was sent since the user saw it is deleted on the server as well", async () => {
  const { commands, links } = linksOver(false);
  const purged = await links.purgeDocument({ note: neverSent });
  expect(purged?.documentId).toBe("server-1");
  expect(commands.at(-1)).toEqual({
    localId: "note-1",
    method: "purgeDocument",
  });
});

test("purgeDocument forwards menu folder and Trash bindings directly to the engine", async () => {
  const { commands, links } = linksOver(true);
  const purged = await links.purgeDocument({
    expectedContainerId: "sub",
    expectedTrashId: "trash",
    note: neverSent,
  });
  expect(purged?.documentId).toBe("server-1");
  expect(commands).toEqual([
    {
      expectedContainerId: "sub",
      expectedTrashId: "trash",
      localId: "note-1",
      method: "purgeDocument",
    },
  ]);
});

test("a copy that has changed since the user saw it is not discarded", async () => {
  const { commands, links } = linksOver(false);
  expect(await links.discardLocalOnlyDocument("note-1")).toBe(false);
  expect(await links.discardOrphanedDocument("note-1")).toBe(false);
  expect(
    commands.map((command) =>
      command.method === "deleteDocument" ? command.onlyIf : command.method,
    ),
  ).toEqual(["never-sent", "without-folder"]);
});
