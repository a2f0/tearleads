import { expect, spyOn, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { accessEvents, accessManifests } from "@tearleads/api-shared/schema";
import * as crypto from "@tearleads/crypto";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  postRecite as post,
  buildReciteRequest as request,
  createReciteScenario as scenario,
} from "../../../test/helpers/containers/containerRecite";
import { withStoredContainerManifest } from "../../../test/helpers/containers/storedContainerMutation";
import {
  decodeServedContainerProjection,
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { clearAccessManifestVerificationMarkers } from "../../../test/helpers/verificationMarkers";
import * as manifestStore from "../../access/read/accessManifestStore";
import { routeApp } from "../../routeApp";
import * as markStoredManifest from "../../workflows/containers/writerProjection/markStoredManifest";
import { ContainerWriterProjectionError } from "../../workflows/containers/writerProjection/types";
import { clearProcessVerificationMarkers } from "../../workflows/containers/writerProjection/verificationMarkers";

const RECITATIONS = 40;

type ReciteScenario = Awaited<ReturnType<typeof scenario>>;

async function recite(
  created: ReciteScenario,
  head: ReciteScenario["child"]["accessManifest"],
  count: number,
) {
  const { owner, root, child } = created;
  let current = head;
  for (let index = 0; index < count; index += 1) {
    const signed = await request({
      path: [root.bundle, current],
      signer: owner,
    });
    const response = await post(child.containerId, owner, signed);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await withStoredContainerManifest(await response.json());
    current = body.accessManifest;
  }
  return current;
}

async function countProjectionStatements(
  containerId: string,
  token: string,
): Promise<number> {
  const counter = { statements: 0 };
  await withDatabaseStatementCounter(counter, async () => {
    const response = await queryContainerWriterProjectionRequest(
      containerId,
      token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    decodeServedContainerProjection(await response.json());
  });
  return counter.statements;
}

async function countSignatureChecks(
  action: () => Promise<void>,
): Promise<number> {
  const verify = spyOn(crypto, "verifySignedAccessEvent");
  try {
    await action();
    return verify.mock.calls.length;
  } finally {
    verify.mockRestore();
  }
}

function countProjectionSignatureChecks(
  containerId: string,
  token: string,
): Promise<number> {
  return countSignatureChecks(async () => {
    const response = await queryContainerWriterProjectionRequest(
      containerId,
      token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    decodeServedContainerProjection(await response.json());
  });
}

function readPreviousManifestHash(
  head: ReciteScenario["child"]["accessManifest"],
): string {
  const previousHash = Reflect.get(head.manifest, "previousManifestHash");
  if (typeof previousHash !== "string") throw new Error("Expected predecessor");
  return previousHash;
}

async function arrangeRecitedChild(count: number) {
  const created = await scenario();
  const head = await recite(created, created.child.accessManifest, count);
  return { ...created, head };
}

async function expectReverifiedThenCached(
  containerId: string,
  token: string,
  minChecks: number,
) {
  expect(
    await countProjectionSignatureChecks(containerId, token),
  ).toBeGreaterThan(minChecks);
  expect(await countProjectionSignatureChecks(containerId, token)).toBe(0);
}

test("a long signed history is verified about once, not on every read", async () => {
  const created = await arrangeRecitedChild(RECITATIONS);
  const { child, head: last, owner } = created;

  // Each mutation marked the head it stored, so no read re-verifies history.
  expect(
    await countProjectionSignatureChecks(child.containerId, owner.token),
  ).toBe(0);

  // Without markers (a rotated secret) the next read verifies the history in
  // full and writes its markers back once committed; later reads do not.
  await clearAccessManifestVerificationMarkers();
  await expectReverifiedThenCached(child.containerId, owner.token, RECITATIONS);
  // A mutation marks the unmarked history its new head depends on.
  await clearAccessManifestVerificationMarkers();
  await recite(created, last, 1);
  expect(
    await countProjectionSignatureChecks(child.containerId, owner.token),
  ).toBe(0);
}, 120_000);

test("reading a longer history issues no queries per retained manifest", async () => {
  const created = await arrangeRecitedChild(20);
  const { child, head: shorter, owner } = created;
  await countProjectionStatements(child.containerId, owner.token);
  const before = await countProjectionStatements(
    child.containerId,
    owner.token,
  );
  await recite(created, shorter, 20);
  await countProjectionStatements(child.containerId, owner.token);
  const after = await countProjectionStatements(child.containerId, owner.token);
  // Count actual SQL work, including joined path heads. The warmed reads
  // must do real work, but 20 more retained manifests add no statements.
  expect(before).toBeGreaterThan(0);
  expect(after).toBe(before);
}, 120_000);

test("markers arrive with the manifest rows a read loads", async () => {
  const { child, owner } = await arrangeRecitedChild(3);
  const select = spyOn(manifestStore, "selectAccessManifestVerificationMac");
  try {
    expect(
      await countProjectionSignatureChecks(child.containerId, owner.token),
    ).toBe(0);
    expect(select).not.toHaveBeenCalled();
  } finally {
    select.mockRestore();
  }
}, 120_000);

test("a marker copied onto another manifest row is not honored", async () => {
  const { child, head, owner } = await arrangeRecitedChild(3);
  const previousHash = readPreviousManifestHash(head);
  const [marked] = await db
    .select({ mac: accessManifests.verificationMac })
    .from(accessManifests)
    .where(eq(accessManifests.manifestHash, head.manifestHash));
  if (!marked?.mac) throw new Error("Expected a marked head");
  await db
    .update(accessManifests)
    .set({ verificationMac: marked.mac })
    .where(eq(accessManifests.manifestHash, previousHash));
  clearProcessVerificationMarkers();
  // The copied MAC binds another manifest, so the predecessor verifies in
  // full and its genuine marker is written back.
  await expectReverifiedThenCached(child.containerId, owner.token, 0);
}, 120_000);

test("a marked head does not hide an edited predecessor row", async () => {
  const { child, head, owner } = await arrangeRecitedChild(3);
  expect(
    await countProjectionSignatureChecks(child.containerId, owner.token),
  ).toBe(0);
  // Edit a stored predecessor's signed event in place; its marker no longer
  // matches the bundle, so the read must verify it and refuse.
  const previousHash = readPreviousManifestHash(head);
  const [predecessor] = await db
    .select({ eventHash: accessManifests.eventHash })
    .from(accessManifests)
    .where(eq(accessManifests.manifestHash, previousHash));
  if (!predecessor) throw new Error("Expected stored predecessor");
  await db
    .update(accessEvents)
    .set({ signature: "invalid" })
    .where(eq(accessEvents.eventHash, predecessor.eventHash));
  const response = await queryContainerWriterProjectionRequest(
    child.containerId,
    owner.token,
  );
  expect(response.status).toBe(200);
  expect(
    decodeServedContainerProjectionItem(await response.json()),
  ).toMatchObject({
    containerId: child.containerId,
    failure: expect.objectContaining({ status: 409 }),
  });
}, 120_000);

test("a refused write-time mark rejects the mutation with a conflict", async () => {
  const created = await scenario();
  const { owner, root, child } = created;
  const mark = spyOn(
    markStoredManifest,
    "markStoredContainerManifest",
  ).mockRejectedValue(
    new ContainerWriterProjectionError(
      "Stored container manifest failed integrity verification: test",
      409,
    ),
  );
  try {
    const response = await post(
      child.containerId,
      owner,
      await request({
        path: [root.bundle, child.accessManifest],
        signer: owner,
      }),
    );
    expect(response.status).toBe(409);
    expect(mark).toHaveBeenCalledTimes(1);
  } finally {
    mark.mockRestore();
  }
  // The refused recitation rolled back, so the old head still extends.
  await recite(created, child.accessManifest, 1);
}, 120_000);

function countKekLogSignatureChecks(
  containerId: string,
  token: string,
): Promise<number> {
  return countSignatureChecks(async () => {
    const response = await routeApp.request(
      `/containers/${containerId}/kek-log`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(response.status, await response.clone().text()).toBe(200);
  });
}

test("a read path that writes no markers still verifies a history once per process", async () => {
  const created = await scenario();
  const { owner, child } = created;
  await recite(created, child.accessManifest, RECITATIONS);
  await clearAccessManifestVerificationMarkers();
  expect(
    await countKekLogSignatureChecks(child.containerId, owner.token),
  ).toBeGreaterThan(RECITATIONS);
  // The KEK log never writes markers back; this process remembers them.
  expect(await countKekLogSignatureChecks(child.containerId, owner.token)).toBe(
    0,
  );
  expect(
    await db
      .select({ manifestHash: accessManifests.manifestHash })
      .from(accessManifests)
      .where(
        and(
          eq(accessManifests.objectId, child.containerId),
          isNotNull(accessManifests.verificationMac),
        ),
      ),
  ).toEqual([]);
}, 120_000);
