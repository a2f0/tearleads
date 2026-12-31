import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerDocumentSyncTombstones,
  documents,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { isRegistrationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { submitRegistration } from "../../../../test/helpers/api";
import { authenticate } from "../../../../test/helpers/authenticate";
import {
  listContainerDocumentPage,
  requestContainerDocumentLanes,
} from "../../../../test/helpers/containers/containerDocumentLaneQuery";
import { createCurrentDocumentProjection } from "../../../../test/helpers/currentProtocolProjection";
import { addMemberGroupUser } from "../../../../test/helpers/organizations/organizationMember";
import { registerUser } from "../../../../test/helpers/registerUser";

test("POST /containers/documents/query serves bound roster profile documents to every organization member on the independent Roster Profiles root and rejects outsiders", async () => {
  const owner = createTestUser();
  const member = createTestUser();
  const outsider = createTestUser();
  owner.fingerprint = await toFingerprint(owner.signing.signingPublicKey);
  const regRes = await submitRegistration(
    owner.signing.signingPublicKey,
    owner.signing.signingPrivateKey,
    owner.kem.publicKey,
    {
      device: owner.device,
      includeRosterProfileDocument: true,
      onGenesisStateHash: (stateHash) => {
        owner.userDeviceStateHash = stateHash;
        owner.userKeyEpoch = 1;
      },
      userKeyEpochSecret: owner.userKeyEpochSecret,
    },
  );
  expect(regRes.status, await regRes.clone().text()).toBe(200);
  const registered = await regRes.json();
  invariant(
    isRegistrationResponse(registered),
    "expected registration response",
  );
  owner.userId = registered.userId;
  owner.rootContainerId = registered.rootContainerId;
  await authenticate(owner);
  await registerUser(member);
  await authenticate(member);
  await registerUser(outsider);
  await authenticate(outsider);

  const rosterContainerId = registered.rosterProfileContainerId;
  const ownerProfileDocId = registered.rosterProfileDocumentId;
  invariant(rosterContainerId, "expected provisioned roster profile container");
  invariant(ownerProfileDocId, "expected provisioned roster profile document");

  await addMemberGroupUser({
    actor: owner,
    memberUserId: member.userId,
    organizationId: registered.organizationId,
  });

  const ownerFingerprint = await toFingerprint(owner.signing.signingPublicKey);
  const memberProfile = await createCurrentDocumentProjection({
    containerIds: [rosterContainerId],
    createdByFingerprint: ownerFingerprint,
    epoch: 1,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId: registered.organizationId,
  });
  await db
    .update(organizationRosterEntries)
    .set({ profileDocumentId: memberProfile.id })
    .where(eq(organizationRosterEntries.userId, member.userId));

  const unlinkedProfileDocId = crypto.randomUUID();
  await db.insert(documents).values({
    createdByFingerprint: ownerFingerprint,
    id: unlinkedProfileDocId,
  });
  await db.insert(containerDocumentSyncTombstones).values({
    containerId: rosterContainerId,
    documentId: unlinkedProfileDocId,
    updatedAt: new Date("2026-05-05T00:10:00.000Z"),
  });

  // Both org admins and ordinary members discover bound roster profiles and
  // tombstones on the independent Roster Profiles root while metadata stays excluded.
  const adminPage = await listContainerDocumentPage(owner.token, {
    containerId: rosterContainerId,
  });
  expect(adminPage.items.map((item) => item.id).sort()).toEqual(
    [ownerProfileDocId, memberProfile.id].sort(),
  );
  expect(adminPage.tombstones.map((item) => item.documentId)).toEqual([
    unlinkedProfileDocId,
  ]);

  const memberPage = await listContainerDocumentPage(member.token, {
    containerId: rosterContainerId,
  });
  expect(memberPage.items.map((item) => item.id).sort()).toEqual(
    [ownerProfileDocId, memberProfile.id].sort(),
  );
  expect(memberPage.tombstones.map((item) => item.documentId)).toEqual([
    unlinkedProfileDocId,
  ]);

  // Outsiders are refused access to the independent Roster Profiles root.
  const outsiderResponse = await requestContainerDocumentLanes(outsider.token, [
    { containerId: rosterContainerId, laneId: "roster" },
  ]);
  expect(outsiderResponse.status).toBe(200);
  const outsiderBody = (await outsiderResponse.json()) as {
    results: Array<{ failure?: { status: number } }>;
  };
  expect(outsiderBody.results[0]?.failure?.status).toBe(403);
});
