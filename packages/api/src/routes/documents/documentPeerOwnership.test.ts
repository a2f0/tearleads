import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentPeerOwners,
  organizationBilling,
  users,
} from "@tearleads/api-shared/schema";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentSyncErrorResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  committedUpdateIds,
  enrollSiblingDeviceSigners,
  peerOwner,
  peerOwnerRecord,
  peerSpan,
  sharedWriterDocument,
  syncPeerSpans,
} from "../../../test/helpers/documents/documentPeerOwnership";
import { sharedWriterWithCommittedOwnerPeer } from "../../../test/helpers/documents/pullQueryFixtures";

const ownerPeer = "900";
const otherOwnerPeer = "1000";
const freshPeer = "777";

async function expectPeerOwnedRefusal(
  response: Response,
  peerFrontiers: readonly {
    readonly committedEndCounter: number;
    readonly peerId: string;
  }[],
) {
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    peerFrontiers: [...peerFrontiers],
  });
}

async function expectClaimedPeerOwner(
  response: Response,
  documentId: string,
  peerId: string,
  expected: {
    readonly ownerDeviceId: string;
    readonly ownerKeyFingerprint: string;
    readonly ownerUserId: string;
  },
) {
  expect(response.status).toBe(200);
  expect(await peerOwnerRecord(documentId, peerId)).toEqual(expected);
}

async function expectSeededOwnerRefusesFromZero(
  ownerRow: {
    readonly ownerDeviceId: string;
    readonly ownerKeyFingerprint: string;
    readonly ownerUserId: string;
  },
  fixture: Awaited<ReturnType<typeof sharedWriterDocument>>,
) {
  await db.insert(documentPeerOwners).values({
    documentId: fixture.created.id,
    ...ownerRow,
    peerId: ownerPeer,
  });
  const refused = await syncPeerSpans(fixture, fixture.writer, [
    peerSpan(ownerPeer, 0, 1),
  ]);
  await expectPeerOwnedRefusal(refused.response, [
    { committedEndCounter: 0, peerId: ownerPeer },
  ]);
}

test("another user may re-assert a peer's committed counters", async () => {
  const fixture = await sharedWriterWithCommittedOwnerPeer(ownerPeer, 5);
  const reassertion = await syncPeerSpans(fixture, fixture.writer, [
    peerSpan(ownerPeer, 2, 5),
  ]);

  expect(reassertion.response.status).toBe(200);
  expect(await committedUpdateIds(reassertion.updateIds)).toHaveLength(1);
  expect(await peerOwner(fixture.created.id, ownerPeer)).toBe(
    fixture.owner.userId,
  );
}, 30_000);

test("extending an unowned peer claims it for the writer, who may extend it again", async () => {
  const fixture = await sharedWriterDocument();
  const { writer } = fixture;

  const claim = await syncPeerSpans(fixture, writer, [
    peerSpan(freshPeer, 0, 3),
  ]);
  expect(claim.response.status).toBe(200);
  expect(await peerOwner(fixture.created.id, freshPeer)).toBe(writer.userId);

  const extension = await syncPeerSpans(fixture, writer, [
    peerSpan(freshPeer, 3, 8),
  ]);
  expect(extension.response.status).toBe(200);
  expect(await committedUpdateIds(extension.updateIds)).toHaveLength(1);
}, 30_000);

test("extending another user's peers is refused with their committed frontiers, and nothing commits", async () => {
  const fixture = await sharedWriterDocument();
  const { owner, writer } = fixture;
  expect(
    (
      await syncPeerSpans(fixture, owner, [
        peerSpan(ownerPeer, 0, 5),
        peerSpan(otherOwnerPeer, 0, 2),
      ])
    ).response.status,
  ).toBe(200);

  // The first update alone would claim a fresh peer; the refusal rolls it
  // back with the two that extend the owner's peers.
  const refused = await syncPeerSpans(fixture, writer, [
    peerSpan(freshPeer, 0, 2),
    peerSpan(ownerPeer, 3, 8),
    peerSpan(otherOwnerPeer, 1, 4),
  ]);

  expect(refused.response.status).toBe(409);
  const body = await refused.response.json();
  expect(isDocumentSyncErrorResponse(body)).toBe(true);
  expect(body).toEqual({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    error: "Document peer is owned by another device",
    peerFrontiers: [
      { committedEndCounter: 2, peerId: otherOwnerPeer },
      { committedEndCounter: 5, peerId: ownerPeer },
    ],
  });
  expect(await committedUpdateIds(refused.updateIds)).toEqual([]);
  expect(await peerOwner(fixture.created.id, freshPeer)).toBeNull();
}, 30_000);

test("one request may chain updates on a new peer", async () => {
  const fixture = await sharedWriterDocument();
  const { writer } = fixture;

  const chained = await syncPeerSpans(fixture, writer, [
    peerSpan(freshPeer, 0, 3),
    peerSpan(freshPeer, 3, 6),
    peerSpan(freshPeer, 6, 7),
  ]);

  expect(chained.response.status).toBe(200);
  expect(await committedUpdateIds(chained.updateIds)).toHaveLength(3);
  expect(await peerOwner(fixture.created.id, freshPeer)).toBe(writer.userId);
}, 30_000);

test("a peer with spans but no owner row is never claimed by a re-assertion", async () => {
  const fixture = await sharedWriterWithCommittedOwnerPeer(ownerPeer, 5);
  await db
    .delete(documentPeerOwners)
    .where(
      and(
        eq(documentPeerOwners.documentId, fixture.created.id),
        eq(documentPeerOwners.peerId, ownerPeer),
      ),
    );

  expect(
    (await syncPeerSpans(fixture, fixture.writer, [peerSpan(ownerPeer, 0, 5)]))
      .response.status,
  ).toBe(200);
  expect(await peerOwner(fixture.created.id, ownerPeer)).toBeNull();

  expect(
    (await syncPeerSpans(fixture, fixture.writer, [peerSpan(ownerPeer, 5, 6)]))
      .response.status,
  ).toBe(200);
  expect(await peerOwner(fixture.created.id, ownerPeer)).toBe(
    fixture.writer.userId,
  );
}, 30_000);

test("an owned peer with no committed spans refuses another user from counter 0", async () => {
  const fixture = await sharedWriterDocument();
  const { owner } = fixture;
  await expectSeededOwnerRefusesFromZero(
    {
      ownerDeviceId: "root",
      ownerKeyFingerprint: owner.fingerprint,
      ownerUserId: owner.userId,
    },
    fixture,
  );
}, 30_000);

test("peer ownership is per device: state-hash rotation passes while sibling device and root key are refused", async () => {
  const fixture = await sharedWriterDocument();
  const { writer } = fixture;
  const {
    deviceA,
    deviceAFingerprint,
    deviceASignerBefore,
    enrollSibling,
    stateHash1,
  } = await enrollSiblingDeviceSigners(writer);

  // Device A claims freshPeer; owner_device_id stores canonical UUID without stateHash.
  const claim = await syncPeerSpans(
    fixture,
    writer,
    [peerSpan(freshPeer, 0, 3)],
    deviceASignerBefore,
  );
  await expectClaimedPeerOwner(claim.response, fixture.created.id, freshPeer, {
    ownerDeviceId: deviceA.deviceId,
    ownerKeyFingerprint: deviceAFingerprint,
    ownerUserId: writer.userId,
  });

  // Enroll sibling Device B on the SAME user, rotating the UserDeviceState chain.
  const {
    deviceASigner: deviceASignerRotated,
    deviceBSigner,
    stateHash2,
  } = await enrollSibling();
  expect(stateHash2).not.toBe(stateHash1);

  // Device A keeps owning freshPeer across state-hash rotation.
  const deviceAExt = await syncPeerSpans(
    fixture,
    writer,
    [peerSpan(freshPeer, 3, 6)],
    deviceASignerRotated,
  );
  expect(deviceAExt.response.status).toBe(200);

  // Same user's sibling Device B is refused when extending Device A's peer.
  const siblingRefused = await syncPeerSpans(
    fixture,
    writer,
    [peerSpan(freshPeer, 6, 8)],
    deviceBSigner,
  );
  expect(siblingRefused.response.status).toBe(409);
  expect(await siblingRefused.response.json()).toEqual({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    error: "Document peer is owned by another device",
    peerFrontiers: [{ committedEndCounter: 6, peerId: freshPeer }],
  });

  // Same user's root signing key is also refused on Device A's peer.
  const rootRefused = await syncPeerSpans(fixture, writer, [
    peerSpan(freshPeer, 6, 8),
  ]);
  await expectPeerOwnedRefusal(rootRefused.response, [
    { committedEndCounter: 6, peerId: freshPeer },
  ]);

  // Sibling Device B MAY still re-assert counters within Device A's frontier.
  const siblingReassert = await syncPeerSpans(
    fixture,
    writer,
    [peerSpan(freshPeer, 0, 6)],
    deviceBSigner,
  );
  expect(siblingReassert.response.status).toBe(200);
}, 30_000);

test("fail-closed migrated owner row refuses even the same user's root key", async () => {
  const fixture = await sharedWriterDocument();
  await expectSeededOwnerRefusesFromZero(
    {
      ownerDeviceId: "",
      ownerKeyFingerprint: "",
      ownerUserId: fixture.writer.userId,
    },
    fixture,
  );
}, 30_000);

test("recoveryRepublish requires a billing-purge replacement owner, shares pre-purge peers across owner devices, and never overrides live device peers", async () => {
  const fixture = await sharedWriterDocument();
  const { owner, writer } = fixture;

  // Ordinary organization refuses recoveryRepublish even for the personal owner.
  const deniedNormal = await syncPeerSpans(
    fixture,
    owner,
    [peerSpan(freshPeer, 0, 2)],
    undefined,
    { recoveryRepublish: true },
  );
  expect(deniedNormal.response.status).toBe(403);

  // Mark owner's personal organization as a billing-purge replacement target.
  const [ownerRow] = await db
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, owner.userId))
    .limit(1);
  if (!ownerRow) throw new Error("Expected registered owner row");
  const purgedOrgId = randomUUID();
  await db.insert(organizationBilling).values({
    organizationId: purgedOrgId,
    replacementOrganizationId: ownerRow.defaultOrganizationId,
    status: "purged",
  });

  // Pre-finalization window: `users.defaultOrganizationId` still points to the
  // purged org before `finalizeReplacementOnServer` runs; recoveryRepublish
  // must already be authorized so background sync does not 403/park intents.
  await db
    .update(users)
    .set({ defaultOrganizationId: purgedOrgId })
    .where(eq(users.id, owner.userId));
  const preFinalizePeer = "901";
  const preFinalizeClaim = await syncPeerSpans(
    fixture,
    owner,
    [peerSpan(preFinalizePeer, 0, 2)],
    undefined,
    { recoveryRepublish: true },
  );
  expect(preFinalizeClaim.response.status).toBe(200);
  expect(await peerOwnerRecord(fixture.created.id, preFinalizePeer)).toEqual({
    ownerDeviceId: "user-recovery",
    ownerKeyFingerprint: "user-recovery",
    ownerUserId: owner.userId,
  });
  await db
    .update(users)
    .set({ defaultOrganizationId: ownerRow.defaultOrganizationId })
    .where(eq(users.id, owner.userId));

  // Non-owner collaborator is still refused recoveryRepublish on the replacement org.
  const deniedCollaborator = await syncPeerSpans(
    fixture,
    writer,
    [peerSpan(freshPeer, 0, 2)],
    undefined,
    { recoveryRepublish: true },
  );
  expect(deniedCollaborator.response.status).toBe(403);

  const { deviceA, deviceAFingerprint, enrollSibling } =
    await enrollSiblingDeviceSigners(owner);
  const { deviceASigner, deviceBSigner } = await enrollSibling();

  // Device A republishes a pre-purge peer (`ownerPeer`) with recoveryRepublish: true.
  const recoveredClaim = await syncPeerSpans(
    fixture,
    owner,
    [peerSpan(ownerPeer, 0, 4)],
    deviceASigner,
    { recoveryRepublish: true },
  );
  expect(recoveredClaim.response.status).toBe(200);
  expect(await peerOwnerRecord(fixture.created.id, ownerPeer)).toEqual({
    ownerDeviceId: "user-recovery",
    ownerKeyFingerprint: "user-recovery",
    ownerUserId: owner.userId,
  });

  // Sibling Device B extends the pre-purge recovery peer cleanly.
  const siblingExtend = await syncPeerSpans(
    fixture,
    owner,
    [peerSpan(ownerPeer, 4, 9)],
    deviceBSigner,
    { recoveryRepublish: true },
  );
  expect(siblingExtend.response.status).toBe(200);

  // Another user is still refused on the user-recovery peer.
  const otherUserRefused = await syncPeerSpans(fixture, writer, [
    peerSpan(ownerPeer, 9, 10),
  ]);
  expect(otherUserRefused.response.status).toBe(409);

  // Device A claims a live post-purge peer (`freshPeer`) WITHOUT recoveryRepublish.
  const liveClaim = await syncPeerSpans(
    fixture,
    owner,
    [peerSpan(freshPeer, 0, 3)],
    deviceASigner,
  );
  await expectClaimedPeerOwner(
    liveClaim.response,
    fixture.created.id,
    freshPeer,
    {
      ownerDeviceId: deviceA.deviceId,
      ownerKeyFingerprint: deviceAFingerprint,
      ownerUserId: owner.userId,
    },
  );

  // Sibling Device B is STILL refused on Device A's live peer even with recoveryRepublish: true.
  const livePeerRefused = await syncPeerSpans(
    fixture,
    owner,
    [peerSpan(freshPeer, 3, 5)],
    deviceBSigner,
    { recoveryRepublish: true },
  );
  await expectPeerOwnedRefusal(livePeerRefused.response, [
    { committedEndCounter: 3, peerId: freshPeer },
  ]);
}, 30_000);
