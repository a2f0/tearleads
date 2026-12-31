import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db } from "@tearleads/api-shared/postgres";
import {
  documentPeerOwners,
  organizationBilling,
  users,
} from "@tearleads/api-shared/schema";
import {
  deviceSignerName,
  generateUserDeviceKeys,
  toFingerprint,
} from "@tearleads/crypto";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isDocumentSyncErrorResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { commitDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import {
  committedUpdateIds,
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
  const { owner, writer } = fixture;
  await db.insert(documentPeerOwners).values({
    documentId: fixture.created.id,
    ownerDeviceId: "root",
    ownerKeyFingerprint: owner.fingerprint,
    ownerUserId: owner.userId,
    peerId: ownerPeer,
  });

  const refused = await syncPeerSpans(fixture, writer, [
    peerSpan(ownerPeer, 0, 1),
  ]);

  expect(refused.response.status).toBe(409);
  expect(await refused.response.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    peerFrontiers: [{ committedEndCounter: 0, peerId: ownerPeer }],
  });
}, 30_000);

test("peer ownership is per device: state-hash rotation passes while sibling device and root key are refused", async () => {
  const fixture = await sharedWriterDocument();
  const { writer } = fixture;
  const deviceA = writer.device;
  const stateHash1 = writer.userDeviceStateHash;
  if (!stateHash1) throw new Error("Expected genesis userDeviceStateHash");
  const deviceAFingerprint = await toFingerprint(
    deviceA.signingKeyPair.signingPublicKey,
  );
  const signerFor = (
    device: typeof deviceA,
    stateHash: string,
    keyFingerprint: string,
  ) => ({
    deviceName: deviceSignerName({ deviceId: device.deviceId, stateHash }),
    keyFingerprint,
    signingPrivateKey: device.signingKeyPair.signingPrivateKey,
  });

  // Device A claims freshPeer; owner_device_id stores canonical UUID without stateHash.
  const claim = await syncPeerSpans(
    fixture,
    writer,
    [peerSpan(freshPeer, 0, 3)],
    signerFor(deviceA, stateHash1, deviceAFingerprint),
  );
  expect(claim.response.status).toBe(200);
  expect(await peerOwnerRecord(fixture.created.id, freshPeer)).toEqual({
    ownerDeviceId: deviceA.deviceId,
    ownerKeyFingerprint: deviceAFingerprint,
    ownerUserId: writer.userId,
  });

  // Enroll sibling Device B on the SAME user, rotating the UserDeviceState chain.
  const deviceB = generateUserDeviceKeys();
  const { stateHash: stateHash2 } = await commitDeviceChange(writer, {
    add: deviceB,
    signedAt: "2026-04-28T12:00:00.000Z",
  });
  const deviceBFingerprint = await toFingerprint(
    deviceB.signingKeyPair.signingPublicKey,
  );
  expect(stateHash2).not.toBe(stateHash1);

  const deviceASignerRotated = signerFor(
    deviceA,
    stateHash2,
    deviceAFingerprint,
  );
  const deviceBSigner = signerFor(deviceB, stateHash2, deviceBFingerprint);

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
  expect(rootRefused.response.status).toBe(409);
  expect(await rootRefused.response.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    peerFrontiers: [{ committedEndCounter: 6, peerId: freshPeer }],
  });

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
  const { writer } = fixture;
  await db.insert(documentPeerOwners).values({
    documentId: fixture.created.id,
    ownerDeviceId: "",
    ownerKeyFingerprint: "",
    ownerUserId: writer.userId,
    peerId: ownerPeer,
  });

  const refused = await syncPeerSpans(fixture, writer, [
    peerSpan(ownerPeer, 0, 1),
  ]);
  expect(refused.response.status).toBe(409);
  expect(await refused.response.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    peerFrontiers: [{ committedEndCounter: 0, peerId: ownerPeer }],
  });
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

  const deviceA = owner.device;
  const stateHash1 = owner.userDeviceStateHash;
  if (!stateHash1) throw new Error("Expected genesis userDeviceStateHash");
  const deviceAFingerprint = await toFingerprint(
    deviceA.signingKeyPair.signingPublicKey,
  );
  const deviceB = generateUserDeviceKeys();
  const { stateHash: stateHash2 } = await commitDeviceChange(owner, {
    add: deviceB,
    signedAt: "2026-04-28T12:00:00.000Z",
  });
  const deviceBFingerprint = await toFingerprint(
    deviceB.signingKeyPair.signingPublicKey,
  );
  const deviceASigner = {
    deviceName: deviceSignerName({
      deviceId: deviceA.deviceId,
      stateHash: stateHash2,
    }),
    keyFingerprint: deviceAFingerprint,
    signingPrivateKey: deviceA.signingKeyPair.signingPrivateKey,
  };
  const deviceBSigner = {
    deviceName: deviceSignerName({
      deviceId: deviceB.deviceId,
      stateHash: stateHash2,
    }),
    keyFingerprint: deviceBFingerprint,
    signingPrivateKey: deviceB.signingKeyPair.signingPrivateKey,
  };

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
  expect(liveClaim.response.status).toBe(200);
  expect(await peerOwnerRecord(fixture.created.id, freshPeer)).toEqual({
    ownerDeviceId: deviceA.deviceId,
    ownerKeyFingerprint: deviceAFingerprint,
    ownerUserId: owner.userId,
  });

  // Sibling Device B is STILL refused on Device A's live peer even with recoveryRepublish: true.
  const livePeerRefused = await syncPeerSpans(
    fixture,
    owner,
    [peerSpan(freshPeer, 3, 5)],
    deviceBSigner,
    { recoveryRepublish: true },
  );
  expect(livePeerRefused.response.status).toBe(409);
  expect(await livePeerRefused.response.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
    peerFrontiers: [{ committedEndCounter: 3, peerId: freshPeer }],
  });
}, 30_000);
