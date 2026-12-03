import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  generateKemSeedAndKeyPair,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { isCommitOrganizationGroupPolicyResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { groupPolicyPayload } from "../../../test/helpers/groupPolicyPayload";
import { prepareUserForAdminGroup } from "../../../test/helpers/organizationAdmin";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import {
  createPolicyTestGroup,
  runGetCurrentPrincipalPolicyWorkflow,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principalPolicy";
import {
  createProjectionWithAdminSigner,
  signPrincipalStateBundle,
} from "../../../test/helpers/principalState";
import { registerUser } from "../../../test/helpers/registerUser";
import { createRouteApp } from "../../routeApp";

// Sign a complete minimal group policy whose only member is the signing user,
// including the exact member envelope committed by the state signature.
async function signSoloGroupState(
  actor: ReturnType<typeof createTestUser>,
  principalId: string,
) {
  const projection = await createProjectionWithAdminSigner(actor.userId, [
    { userId: actor.userId },
  ]);
  const groupKem = generateKemSeedAndKeyPair();
  const [wrappedGroupKey] = await wrapDekForRecipients(groupKem.secretKey, [
    actor.userEncryptionKem.publicKey,
  ]);
  invariant(wrappedGroupKey, "expected principal member envelope");
  const memberEnvelopes = [
    {
      userId: actor.userId,
      userDeviceStateHash: actor.userDeviceStateHash,
      userKeyEpoch: actor.userKeyEpoch,
      memberKeyFingerprint: await toFingerprint(
        actor.userEncryptionKem.publicKey,
      ),
      kemCipherText: bytesToBase64(wrappedGroupKey.kemCipherText),
      wrappedKey: bytesToBase64(wrappedGroupKey.wrappedKey),
    },
  ];
  return signPrincipalStateBundle({
    principalType: "group",
    principalId,
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
    keyFingerprint: await toFingerprint(groupKem.publicKey),
    members: [{ userId: actor.userId }],
    projection,
    payloadCiphertext: await groupPolicyPayload(principalId, projection),
    signedAt: "2026-04-08T16:00:00.000Z",
    signerUserId: actor.userId,
    signerUserKeyFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
    memberEnvelopes,
  });
}

async function signAdminsAccessGain(
  actor: ReturnType<typeof createTestUser>,
  member: ReturnType<typeof createTestUser>,
) {
  return prepareUserForAdminGroup({
    actor,
    member,
    organizationId: await getDefaultOrganizationId(actor.userId),
  });
}

function sharedWithYouUserIds(
  events: ReadonlyArray<Record<string, unknown>>,
): string[] {
  return events
    .filter((event) => Reflect.get(event, "type") === "shared_with_you")
    .map((event) => Reflect.get(event, "userId"))
    .filter((userId): userId is string => typeof userId === "string");
}

test("combined policy commit for an ungranted group does not publish shared_with_you", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);

  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    publish: async (event) => {
      publishedEvents.push(event);
    },
  });

  const principalId = crypto.randomUUID();
  await createPolicyTestGroup(actor.userId, principalId);
  const organizationId = await getDefaultOrganizationId(actor.userId);
  const signedState = await signSoloGroupState(actor, principalId);

  let original: { path: string; init: RequestInit } | undefined;
  const putPolicyResponse = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: principalId,
    groupPolicy: signedState,
    organizationId,
    request: (path, init) => {
      original = { path, init };
      return app.request(path, init);
    },
  });
  expect(putPolicyResponse.status).toBe(200);

  expect(sharedWithYouUserIds(publishedEvents)).toEqual([]);
  // Invalidation must not depend on gaining members: removals also reach
  // existing subscriptions through the changed principal identity.
  expect(publishedEvents).toContainEqual({
    type: "principal_access_changed",
    principalType: "group",
    principalId,
  });
  expect(publishedEvents).not.toContainEqual({
    type: "principal_access_changed",
    principalType: "organization",
    principalId: organizationId,
  });
  if (!original) throw new Error("Missing original policy request");
  const count = publishedEvents.length;
  const replay = await app.request(original.path, original.init);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(await putPolicyResponse.json());
  expect(publishedEvents).toHaveLength(count);
});

test("combined policy commit for granted Admins access notifies only the newly reachable user", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
  const member = createTestUser();
  await registerUser(member);

  const { adminGroupId, request } = await signAdminsAccessGain(actor, member);
  const organizationId = await getDefaultOrganizationId(actor.userId);
  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    publish: async (event) => {
      publishedEvents.push(event);
    },
  });

  const putPolicyResponse = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: adminGroupId,
    groupPolicy: request,
    organizationId,
    request: (path, init) => app.request(path, init),
  });

  expect(putPolicyResponse.status).toBe(200);
  expect(sharedWithYouUserIds(publishedEvents)).toEqual([member.userId]);
});

// The policy and envelopes commit before notification delivery, so a transient
// publish failure must not turn a real granted access gain into a 500.
// Allow the identity registrations and signed policy setup to run under suite load.
test("combined policy commit still succeeds when shared_with_you publish throws", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
  const member = createTestUser();
  await registerUser(member);

  const { adminGroupId, request } = await signAdminsAccessGain(actor, member);
  const organizationId = await getDefaultOrganizationId(actor.userId);

  const app = createRouteApp({
    publish: async () => {
      throw new Error("publish transport unavailable");
    },
  });

  const putPolicyResponse = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: adminGroupId,
    groupPolicy: request,
    organizationId,
    request: (path, init) => app.request(path, init),
  });
  expect(putPolicyResponse.status).toBe(200);
  const storedPolicy = await putPolicyResponse.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(storedPolicy),
    "expected compound principal policy response",
  );
  const sortByMemberId = <T extends { userId: string }>(
    envelopes: readonly T[],
  ) =>
    [...envelopes].sort((left, right) =>
      left.userId.localeCompare(right.userId),
    );
  const stored = await runGetCurrentPrincipalPolicyWorkflow(
    db,
    "group",
    adminGroupId,
  );
  expect(stored.currentState.stateHash).toBe(
    storedPolicy.groupPolicy.head.stateHash,
  );
  expect(sortByMemberId(stored.currentMemberEnvelopes.envelopes)).toEqual(
    sortByMemberId(request.memberEnvelopes),
  );
});
