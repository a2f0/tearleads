import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { groups as groupsTable } from "@tearleads/api-shared/schema";
import {
  generateKemSeedAndKeyPair,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { getCurrentOrganizationAdminAuthority } from "../../../test/helpers/organizations/organizationAdmin";
import { addOrganizationMember } from "../../../test/helpers/organizations/organizationMembership";
import {
  getGroupPolicyBundle,
  requestGroupPolicy,
  seedGroupPolicy,
  signGroupPolicyForActor,
} from "../../../test/helpers/principals/policyFixtures";
import {
  createPolicyTestGroup,
  putGroupPolicy,
  readCommittedGroupPolicy,
  runGetCurrentPrincipalPolicyWorkflow,
  submitOrganizationGroupPolicyCommit,
  toPolicyRequest,
} from "../../../test/helpers/principals/principalPolicy";
import {
  registerAndAuthenticateWithOrganization,
  registeredUser,
} from "../../../test/helpers/registerUser";

// The combined write binds the exact envelope set into the signed state and
// requires the authenticated requester to be that signer. An unrelated user
// therefore cannot replace stored wraps by replaying the public policy with
// different, otherwise well-formed ciphertext.
test("PUT /principals/:principalType/:principalId/policy rejects a non-signer and preserves existing envelopes", async () => {
  const owner = await registeredUser();
  // An unrelated authenticated user: registered, with a valid session, but not
  // a member of the target principal.
  const outsider = await registeredUser();

  const principalKem = generateKemSeedAndKeyPair();
  const { organizationId, principalId, signedState } = await seedGroupPolicy({
    actor: owner,
    principalKem,
  });
  const legitimateEnvelope = signedState.memberEnvelopes[0];
  invariant(legitimateEnvelope, "expected legitimate member envelope");

  // The bundle is not served to an account outside the principal, so the
  // outsider replays the owner's signed state obtained out of band and submits
  // alternate, real wrapped material with it.
  expect((await requestGroupPolicy(outsider, principalId)).status).toBe(403);

  const [alternateWrappedKey] = await wrapDekForRecipients(
    principalKem.secretKey,
    [owner.kem.publicKey],
  );
  invariant(alternateWrappedKey, "expected alternate member envelope");
  const alternateEnvelope = {
    ...legitimateEnvelope,
    kemCipherText: bytesToBase64(alternateWrappedKey.kemCipherText),
    wrappedKey: bytesToBase64(alternateWrappedKey.wrappedKey),
  };

  const attackResponse = await submitOrganizationGroupPolicyCommit({
    actor: outsider,
    groupId: principalId,
    groupPolicy: {
      ...toPolicyRequest(signedState),
      memberEnvelopes: [alternateEnvelope],
    },
    organizationId,
  });

  expect(attackResponse.status).toBe(403);
  expect(await attackResponse.json()).toEqual({
    error: "Principal policy signer does not match authenticated requester",
  });

  // The legitimate envelopes must survive untouched.
  const policyBundle = await getGroupPolicyBundle(owner, principalId);
  expect(policyBundle.currentMemberEnvelopes.envelopes).toEqual(
    signedState.memberEnvelopes,
  );
});

test("PUT /principals/:principalType/:principalId/policy rejects signers who are not admins", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const principalId = crypto.randomUUID();
  await createPolicyTestGroup(actor.userId, principalId);
  const signedState = await signGroupPolicyForActor({
    actor,
    principalId,
    projection: [{ userId: actor.userId, role: "member" }],
  });

  const response = await putGroupPolicy({
    actor,
    organizationId,
    principalId,
    signedState,
  });

  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: "Principal state signer must be an admin",
  });
});

test("PUT /principals/:principalType/:principalId/policy allows org admins to update org-scoped group policy", async () => {
  const orgAdmin = createTestUser();
  const organizationId =
    await registerAndAuthenticateWithOrganization(orgAdmin);
  const groupAdmin = await registeredUser();
  await addOrganizationMember({
    actor: orgAdmin,
    member: groupAdmin,
    organizationId,
  });

  const groupId = crypto.randomUUID();
  await db.insert(groupsTable).values({
    id: groupId,
    organizationId,
  });
  const externalAuthority =
    await getCurrentOrganizationAdminAuthority(organizationId);

  const principalKem = generateKemSeedAndKeyPair();
  const initialState = await signGroupPolicyForActor({
    actor: orgAdmin,
    principalId: groupId,
    principalKem,
    members: [],
    projection: [],
    externalAuthority,
  });
  const initialResponse = await putGroupPolicy({
    actor: orgAdmin,
    organizationId,
    principalId: groupId,
    signedState: initialState,
  });
  expect(initialResponse.status).toBe(200);
  const initialStoredState = (await readCommittedGroupPolicy(initialResponse))
    .head;
  const successorState = await signGroupPolicyForActor({
    actor: orgAdmin,
    principalId: groupId,
    version: 2,
    prevStateHash: initialStoredState.stateHash,
    keyEpoch: initialStoredState.keyEpoch,
    principalKem,
    projection: [
      { userId: groupAdmin.userId, role: "admin" },
      { userId: orgAdmin.userId, role: "member" },
    ],
    externalAuthority,
    signedAt: "2026-04-08T16:01:00.000Z",
  });

  const successorResponse = await putGroupPolicy({
    actor: orgAdmin,
    organizationId,
    principalId: groupId,
    signedState: successorState,
  });

  expect(successorResponse.status).toBe(200);
  const successorStoredPolicy =
    await readCommittedGroupPolicy(successorResponse);
  expect(successorStoredPolicy.head.version).toBe(2);
  const storedSuccessor = await runGetCurrentPrincipalPolicyWorkflow(
    db,
    "group",
    groupId,
  );
  expect(storedSuccessor.currentState.stateHash).toBe(
    successorStoredPolicy.head.stateHash,
  );
  expect(storedSuccessor.currentState.signerUserId).toBe(orgAdmin.userId);
}, 10_000);
