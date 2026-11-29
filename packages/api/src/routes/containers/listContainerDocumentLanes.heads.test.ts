import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerDocumentSyncTombstones,
  containers,
  documents,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { ContainerDocumentSummary } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  listContainerDocumentHeadsPage,
  listContainerDocumentPage,
  readContainerDocumentLaneResults,
  requestContainerDocumentLanes,
} from "../../../test/helpers/containerDocumentLaneQuery";
import { createReciteScenario } from "../../../test/helpers/containerRecite";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import { expectedDiscoveryId } from "../../../test/helpers/discoveryTimestamp";
import { registerUser } from "../../../test/helpers/registerUser";
import * as keyingReadAccess from "../../workflows/keyingReadAccess";
import { KeyingReadAccessError } from "../../workflows/keyingReadAccess";

async function organizationIdOf(containerId: string): Promise<string> {
  const [row] = await db
    .select({ organizationId: containers.organizationId })
    .from(containers)
    .where(eq(containers.id, containerId))
    .limit(1);
  invariant(row, "expected container row");
  return row.organizationId;
}

async function registeredOwner(): Promise<TestUser> {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  return owner;
}

/** Documents linked into the owner's root, published in the order given. */
async function createRootDocuments(owner: TestUser, epochs: readonly number[]) {
  const organizationId = await organizationIdOf(owner.rootContainerId);
  const createdByFingerprint = await toFingerprint(
    owner.signing.signingPublicKey,
  );
  const created = [];
  for (const [index, epoch] of epochs.entries()) {
    const document = await createCurrentDocumentProjection({
      containerIds: [owner.rootContainerId],
      createdByFingerprint,
      epoch,
      manifestHash: `document-manifest:${crypto.randomUUID()}`,
      organizationId,
    });
    await db
      .update(documents)
      .set({
        updateCount: index + 1,
        updatedAt: new Date(Date.UTC(2026, 4, 5, 0, 0, index)),
      })
      .where(eq(documents.id, document.id));
    created.push(document);
  }
  return created;
}

/** What a heads-only lane keeps of a full row. */
function headOf(item: ContainerDocumentSummary) {
  return {
    currentAccessEpoch: item.currentAccessEpoch,
    currentAccessStateHash: item.currentAccessStateHash,
    id: item.id,
    updateCount: item.updateCount,
  };
}

test("a heads-only lane lists the full lane's documents, heads, and tombstones", async () => {
  const owner = await registeredOwner();
  const [first, second, hidden] = await createRootDocuments(owner, [1, 4, 2]);
  invariant(first && second && hidden, "expected three documents");
  // A roster profile document is withheld from a full lane; a tombstone is
  // served by one.
  await db
    .update(organizationRosterEntries)
    .set({ profileDocumentId: hidden.id })
    .where(eq(organizationRosterEntries.userId, owner.userId));
  const removedDocumentId = crypto.randomUUID();
  await db.insert(containerDocumentSyncTombstones).values({
    containerId: owner.rootContainerId,
    documentId: removedDocumentId,
    updatedAt: new Date("2026-05-05T00:05:00.000Z"),
  });

  // One batch may mix both shapes; each lane answers in the shape it asked for.
  const [full, heads] = await readContainerDocumentLaneResults(
    await requestContainerDocumentLanes(owner.token, [
      { containerId: owner.rootContainerId, laneId: "full" },
      { containerId: owner.rootContainerId, headsOnly: true, laneId: "heads" },
    ]),
  );
  invariant(full && "page" in full, "expected the full lane to list");
  invariant(heads && "page" in heads, "expected the heads lane to list");

  expect(full.page.items.map((item) => item.id)).toEqual([first.id, second.id]);
  expect(full.page.heads).toBeUndefined();
  // Heads take the place of the summaries: the same rows in the same order.
  expect(heads.page.items).toEqual([]);
  expect(heads.page.heads).toEqual(full.page.items.map(headOf));
  expect(heads.page.heads).toEqual([
    {
      currentAccessEpoch: 1,
      currentAccessStateHash: first.manifestHash,
      id: first.id,
      updateCount: 1,
    },
    {
      currentAccessEpoch: 4,
      currentAccessStateHash: second.manifestHash,
      id: second.id,
      updateCount: 2,
    },
  ]);
  expect(heads.page.tombstones).toEqual(full.page.tombstones);
  expect(heads.page.tombstones.map((row) => row.documentId)).toEqual([
    removedDocumentId,
  ]);
  expect(heads.page.hasMore).toBe(full.page.hasMore);
  // Each cursor has its own IV; both stand at the same row.
  expect(heads.page.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: full.page.nextWatermark?.updatedAt ?? "",
  });
});

test("a heads-only lane is refused exactly as the full lane is", async () => {
  const owner = await registeredOwner();
  const otherUser = await registeredOwner();
  const missingContainerId = crypto.randomUUID();
  const lanes = [
    { containerId: otherUser.rootContainerId, laneId: "foreign" },
    { containerId: missingContainerId, laneId: "missing" },
  ];

  const [full, heads] = await Promise.all(
    [false, true].map(async (headsOnly) =>
      readContainerDocumentLaneResults(
        await requestContainerDocumentLanes(
          owner.token,
          lanes.map((lane) => ({ ...lane, ...(headsOnly && { headsOnly }) })),
        ),
      ),
    ),
  );

  expect(heads).toEqual([
    { failure: { error: "Forbidden", status: 403 }, laneId: "foreign" },
    {
      failure: {
        code: "container_not_found",
        error: expect.any(String),
        status: 404,
      },
      laneId: "missing",
    },
  ]);
  expect(heads).toEqual(full ?? []);
});

test("heads-only pages follow the full listing's pages and cursors", async () => {
  const owner = await registeredOwner();
  const created = await createRootDocuments(owner, [1, 2, 3]);
  const lane = { containerId: owner.rootContainerId, limit: 1 };

  const fullPages = [];
  const headsPages = [];
  let fullWatermark = null;
  let headsWatermark = null;
  for (const _ of created) {
    const fullPage = await listContainerDocumentPage(owner.token, {
      ...lane,
      watermark: fullWatermark,
    });
    const headsPage = await listContainerDocumentHeadsPage(owner.token, {
      ...lane,
      watermark: headsWatermark,
    });
    fullPages.push(fullPage);
    headsPages.push(headsPage);
    fullWatermark = fullPage.nextWatermark;
    headsWatermark = headsPage.nextWatermark;
  }

  expect(
    fullPages.flatMap((page) => page.items.map((item) => item.id)),
  ).toEqual(created.map((document) => document.id));
  expect(headsPages.map((page) => page.heads)).toEqual(
    fullPages.map((page) => page.items.map(headOf)),
  );
  expect(headsPages.map((page) => page.hasMore)).toEqual([true, true, false]);
  expect(headsPages.map((page) => page.hasMore)).toEqual(
    fullPages.map((page) => page.hasMore),
  );

  // One cursor scope: a cursor either shape sealed resumes the other.
  const second = created[1];
  invariant(second, "expected a second document");
  const headsAfterFull = await listContainerDocumentHeadsPage(owner.token, {
    ...lane,
    watermark: fullPages[0]?.nextWatermark,
  });
  const fullAfterHeads = await listContainerDocumentPage(owner.token, {
    ...lane,
    watermark: headsPages[0]?.nextWatermark,
  });
  expect(headsAfterFull.heads.map((head) => head.id)).toEqual([second.id]);
  expect(fullAfterHeads.items.map((item) => item.id)).toEqual([second.id]);
});

test("a watermarked heads-only lane lists only what moved since", async () => {
  const owner = await registeredOwner();
  const [settled, moved] = await createRootDocuments(owner, [1, 2]);
  invariant(settled && moved, "expected two documents");
  const lane = { containerId: owner.rootContainerId };
  const { nextWatermark: watermark } = await listContainerDocumentHeadsPage(
    owner.token,
    lane,
  );
  invariant(watermark, "expected a cursor past both documents");

  // Nothing moved: an empty page that keeps the cursor it was asked from.
  expect(
    await listContainerDocumentHeadsPage(owner.token, { ...lane, watermark }),
  ).toEqual({
    hasMore: false,
    heads: [],
    items: [],
    nextWatermark: watermark,
    tombstones: [],
  });

  // An accepted update republishes its document past the cursor.
  await db
    .update(documents)
    .set({ updateCount: 7, updatedAt: new Date("2026-05-06T00:00:00.000Z") })
    .where(eq(documents.id, moved.id));
  const full = await listContainerDocumentPage(owner.token, {
    ...lane,
    watermark,
  });
  const heads = await listContainerDocumentHeadsPage(owner.token, {
    ...lane,
    watermark,
  });
  expect(full.items.map((item) => item.id)).toEqual([moved.id]);
  expect(heads.heads).toEqual(full.items.map(headOf));
  expect(heads.heads[0]?.updateCount).toBe(7);
});

test("a heads-only lane resolves no linked container, so that container's conflict cannot fail it", async () => {
  const { owner, root, child } = await createReciteScenario();
  const rootId = root.kekState.containerId;
  const document = await createCurrentDocumentProjection({
    containerIds: [child.containerId, rootId],
    createdByFingerprint: `test-fingerprint:${crypto.randomUUID()}`,
    organizationId: await organizationIdOf(rootId),
  });
  // Resolving the document's other link, the root, conflicts.
  const resolveBatch = keyingReadAccess.resolveReadableContainerAccessBatch;
  const linkedContainerReads: string[][] = [];
  const spy = spyOn(
    keyingReadAccess,
    "resolveReadableContainerAccessBatch",
  ).mockImplementation(async (input) => {
    linkedContainerReads.push([...input.containerIds]);
    if (!input.containerIds.includes(rootId)) return resolveBatch(input);
    return new Map(
      input.containerIds.map((containerId) => [
        containerId,
        {
          reason: new KeyingReadAccessError("Container KEK missing", 409),
          status: "rejected" as const,
        },
      ]),
    );
  });
  try {
    const list = async (headsOnly?: true) => {
      const [result] = await readContainerDocumentLaneResults(
        await requestContainerDocumentLanes(owner.token, [
          { containerId: child.containerId, headsOnly },
        ]),
      );
      return result;
    };

    const heads = await list(true);
    invariant(heads && "page" in heads, "expected the heads lane to list");
    expect(heads.page.heads?.map((head) => head.id)).toEqual([document.id]);
    // The lane's own gate reads the lane container's path; nothing read the
    // document's other link.
    expect(linkedContainerReads).toEqual([]);

    // The full lane reports that link's access, so it fails on the conflict.
    expect(await list()).toEqual({
      failure: { error: "Container KEK missing", status: 409 },
      laneId: "lane-0",
    });
    expect(linkedContainerReads).toEqual([[rootId]]);
  } finally {
    spy.mockRestore();
  }
}, 120_000);
