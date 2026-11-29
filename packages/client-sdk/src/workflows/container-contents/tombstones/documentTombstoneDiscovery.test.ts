import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { DocumentContainerProjectionRepository as Links } from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { ContainerDocumentTombstoneHoldRepository } from "../../../data/persistence/documents/containerDocumentTombstoneHoldRepository";
import { HELD_TOMBSTONE_RETRY_INTERVAL_MS } from "../../../data/persistence/documents/containerDocumentTombstoneHoldsPersistence";
import { sqlDocumentsPersistence as documents } from "../../../data/persistence/documents/documentsPersistence";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { defaultContainerContentsPersistence } from "../containerPersistence";
import {
  discoverContainerDocuments,
  laneLister,
} from "../documentDiscovery/documentDiscovery.testUtils";
import type {
  ContainerDocumentTombstone,
  ContainerDocumentTombstoneHoldStore,
  ContainerDocumentTombstoneVerifier,
} from "../documentDiscovery/documentDiscoveryTypes";
import { createContainerDocumentQueriesFromRuntime } from "../documentQueries";
import {
  saveTestContainer,
  saveTestDocument,
} from "../documentQueries/documentQueries.testFixtures";

const holds = (execSql: ExecSql) =>
  new ContainerDocumentTombstoneHoldRepository(execSql);

const at = "2026-09-20T00:00:00.000Z";
const tombstone: ContainerDocumentTombstone = {
  containerId: "real-folder",
  documentId: "doc",
  updatedAt: at,
};

/** The production hold store, with every hold immediately due for retry. */
function createHoldStore(
  execSql: ExecSql,
): ContainerDocumentTombstoneHoldStore {
  const clock = { now: Date.parse(at) };
  const repository = new ContainerDocumentTombstoneHoldRepository(
    execSql,
    () => new Date(clock.now),
  );
  return {
    holdContainerDocumentTombstones: (tombstones) =>
      repository.holdContainerDocumentTombstones(tombstones),
    listHeldContainerDocumentTombstones: (containerIds) => {
      clock.now += HELD_TOMBSTONE_RETRY_INTERVAL_MS + 1_000;
      return repository.listRetryableHeldContainerDocumentTombstones(
        containerIds,
      );
    },
    listKnownContainerDocumentPlacements: (placements) =>
      repository.listKnownContainerDocumentPlacements(placements),
    refuteContainerDocumentTombstoneHolds: (placements) =>
      repository.refuteContainerDocumentTombstoneHolds(placements),
  };
}

async function seed(execSql: ExecSql) {
  await defaultContainerContentsPersistence.ensureSchema(execSql);
  await documents.ensureSchema(execSql);
  for (const id of ["real-folder", "server-chosen", "other"]) {
    await saveTestContainer({
      execSql,
      id,
      name: id,
      parentId: null,
      timestamp: at,
    });
  }
  await saveTestDocument({
    containerId: "real-folder",
    documentId: "doc",
    execSql,
    id: "doc-local",
    title: "Note",
    updatedAt: at,
  });
  // The listing already seeded a bogus link row for the server-chosen folder.
  await new Links(execSql).replaceDocumentLinks("doc", [
    "real-folder",
    "server-chosen",
  ]);
  return {
    ...createContainerDocumentQueriesFromRuntime({ infra: { execSql } }),
    ...createHoldStore(execSql),
    beginDocumentDiscovery: async () => 1,
    oweListedDocumentReads: async () => [],
    verifyDiscoveredDocuments: async () => ({
      inputs: [],
      isCurrent: async () => true,
      commit: async () => true,
    }),
  };
}

type Store = Awaited<ReturnType<typeof seed>>;

function discoverRealFolder(
  store: Store,
  input: {
    tombstones: ContainerDocumentTombstone[];
    verify: ContainerDocumentTombstoneVerifier;
  },
) {
  return discoverContainerDocuments({
    ...store,
    containerId: "real-folder",
    listContainerDocumentLanes: laneLister(async () => ({
      hasMore: false,
      items: [],
      nextWatermark: { id: "doc", updatedAt: at },
      tombstones: input.tombstones,
    })),
    upsertDiscoveredDocuments: async (inputs) => ({
      deferredDocumentIds: new Set(),
      summaries: await store.upsertDiscoveredDocuments(inputs),
    }),
    verifyContainerDocumentTombstones: input.verify,
  });
}

const visibleIn = async (store: Store, containerId: string) =>
  (
    await store.listContainerItemWindow({
      containerId,
      limit: 10,
      offset: 0,
      sort: { direction: "asc", key: "name" },
    })
  ).rows
    .filter((row) => row.itemKind === "document")
    .map((row) => row.documentId);

test("a listing tombstone the signed head still links cannot re-home the document", async () => {
  const { close, execSql } = await createTestExecSql(
    "tombstone-attack-refuted",
  );
  try {
    const store = await seed(execSql);

    await discoverRealFolder(store, {
      tombstones: [tombstone],
      verify: async (candidates) =>
        candidates.map((candidate) => ({
          kind: "refuted",
          linkedContainerIds: [candidate.containerId],
          tombstone: candidate,
        })),
    });

    expect(await documents.loadDocument(execSql, "doc-local")).toMatchObject({
      containerId: "real-folder",
    });
    expect(await new Links(execSql).listLinkedContainerIds("doc")).toEqual([
      "real-folder",
      "server-chosen",
    ]);
    expect(await visibleIn(store, "real-folder")).toEqual(["doc"]);
    expect(await store.loadContainerDocumentWatermark("real-folder")).toEqual({
      id: "doc",
      updatedAt: at,
    });
  } finally {
    close();
  }
});

test("an unverifiable tombstone hides the placement until a verified head settles it", async () => {
  const { close, execSql } = await createTestExecSql("tombstone-attack-held");
  try {
    const store = await seed(execSql);

    await discoverRealFolder(store, {
      tombstones: [tombstone],
      verify: async (candidates) =>
        candidates.map((candidate) => ({
          kind: "unverified",
          tombstone: candidate,
        })),
    });

    // Hidden, but the real placement is retained and nothing was repointed.
    expect(await visibleIn(store, "real-folder")).toEqual([]);
    expect(await documents.loadDocument(execSql, "doc-local")).toMatchObject({
      containerId: "real-folder",
    });
    expect(await new Links(execSql).listLinkedContainerIds("doc")).toEqual([
      "real-folder",
      "server-chosen",
    ]);

    // The next discovery of the folder retries the hold with no new
    // tombstones; a verified head that still links the folder releases it.
    const retried: ContainerDocumentTombstone[][] = [];
    await discoverRealFolder(store, {
      tombstones: [],
      verify: async (candidates) => {
        retried.push([...candidates]);
        return candidates.map((candidate) => ({
          kind: "refuted",
          linkedContainerIds: [candidate.containerId],
          tombstone: candidate,
        }));
      },
    });
    expect(retried).toEqual([[tombstone]]);
    expect(await visibleIn(store, "real-folder")).toEqual(["doc"]);
    expect(
      await holds(execSql).listContainerDocumentTombstoneHolds(["real-folder"]),
    ).toMatchObject([{ containerId: "real-folder", hidden: false }]);

    // A later verified head that omits the folder applies the removal. The
    // listing-seeded row is not in the head link set either, so it goes too:
    // the document is unplaced, never re-homed into the server-chosen folder.
    await discoverRealFolder(store, {
      tombstones: [tombstone],
      verify: async (candidates) =>
        candidates.map((candidate) => ({
          kind: "verified",
          tombstone: {
            ...candidate,
            accessEpoch: 1,
            linkedContainerIds: ["moved-to"],
          },
        })),
    });
    expect(await new Links(execSql).listLinkedContainerIds("doc")).toEqual([]);
    expect(await documents.loadDocument(execSql, "doc-local")).toMatchObject({
      containerId: null,
    });
    expect(await visibleIn(store, "real-folder")).toEqual([]);
    expect(await visibleIn(store, "server-chosen")).toEqual([]);
    expect(
      await store.hasOrphanedDocuments({ currentOrganizationId: "org-1" }),
    ).toBe(true);
  } finally {
    close();
  }
});

test("discovery retries only the listed container's holds", async () => {
  const { close, execSql } = await createTestExecSql(
    "tombstone-hold-retry-lane",
  );
  try {
    const store = await seed(execSql);
    await new Links(execSql).replaceDocumentLinks("doc", [
      "real-folder",
      "other",
    ]);
    await store.holdContainerDocumentTombstones(
      [tombstone, { ...tombstone, containerId: "other" }],
      async () => true,
    );

    const retried: ContainerDocumentTombstone[][] = [];
    await discoverRealFolder(store, {
      tombstones: [],
      verify: async (candidates) => {
        retried.push([...candidates]);
        return candidates.map((candidate) => ({
          kind: "refuted",
          linkedContainerIds: [candidate.containerId],
          tombstone: candidate,
        }));
      },
    });

    expect(retried).toEqual([[tombstone]]);
    expect(
      await holds(execSql).listContainerDocumentTombstoneHolds([
        "real-folder",
        "other",
      ]),
    ).toMatchObject([
      { containerId: "other", hidden: true },
      { containerId: "real-folder", hidden: false },
    ]);
  } finally {
    close();
  }
});
