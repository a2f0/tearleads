import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  computePrincipalStateHash,
  deviceSignerName,
  generateKemSeedAndKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { groupPolicyPayload } from "../../../test/helpers/groupPolicyPayload";
import { postOrganizationGroup } from "../../../test/helpers/organizations/groupRouteFixtures";
import { signPrincipalStateBundle } from "../../../test/helpers/principalState";
import {
  type DirectorySignerSpec,
  loadDefaultOrganization,
  signDirectoryPolicySuccessor,
  submitPolicyCommitRequest,
} from "../../../test/helpers/principals/compoundPolicyFixtures";
import { registeredUser } from "../../../test/helpers/registerUser";
import { commitDeviceChange } from "../../../test/helpers/userDeviceChain";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { loadAuthoritativeOrganizationGroupHeads } from "../../workflows/organizations/organizationGroupDirectoryValidation";
import { getPrincipalPolicyForStateWithExecutor } from "../../workflows/principals/getCurrentPrincipalPolicy";

async function enrollSecondDevice(user: TestUser) {
  const device = generateUserDeviceKeys();
  const { stateHash } = await commitDeviceChange(user, {
    add: device,
    signedAt: "2026-09-01T00:00:00.000Z",
  });
  return {
    device,
    signerDeviceId: deviceSignerName({ deviceId: device.deviceId, stateHash }),
    signerFingerprint: await toFingerprint(
      device.signingKeyPair.signingPublicKey,
    ),
    signingPrivateKey: device.signingKeyPair.signingPrivateKey,
  };
}

function rootSigner(
  actor: TestUser,
  signerDeviceId = "root",
): DirectorySignerSpec {
  return {
    signerDeviceId,
    signerFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
  };
}

async function createEmptyCustomGroup(
  actor: TestUser,
  signer: DirectorySignerSpec,
) {
  const org = await loadDefaultOrganization(actor.userId);
  const admin = await getCurrentPrincipalState("group", org.adminGroupId, db);
  invariant(admin, "expected admin state");
  const groupId = crypto.randomUUID();
  const groupKem = generateKemSeedAndKeyPair();
  const signedAt = "2026-09-01T11:00:00.000Z";
  const initialGroupPolicy = await signPrincipalStateBundle({
    principalType: "group",
    principalId: groupId,
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
    keyFingerprint: await toFingerprint(groupKem.publicKey),
    members: [],
    projection: [],
    grants: [],
    externalAuthority: {
      keyEpoch: admin.keyEpoch,
      keyFingerprint: admin.keyFingerprint,
      principalId: admin.principalId,
      principalType: "group",
      stateHash: admin.stateHash,
      version: admin.version,
    },
    payloadCiphertext: await groupPolicyPayload(
      groupId,
      [],
      "Custom",
      org.organizationId,
    ),
    signedAt,
    ...(signer.signerDeviceId !== undefined
      ? { signerDeviceId: signer.signerDeviceId }
      : {}),
    signerUserId: actor.userId,
    signerUserKeyFingerprint: signer.signerFingerprint,
    signingPrivateKey: signer.signingPrivateKey,
    memberEnvelopes: [],
  });
  const currentHeads = await loadAuthoritativeOrganizationGroupHeads({
    executor: db,
    organizationId: org.organizationId,
  });
  const { organizationPolicy } = await signDirectoryPolicySuccessor({
    actor,
    groupHeads: [
      ...currentHeads,
      {
        principalType: "group",
        principalId: groupId,
        version: 1,
        keyEpoch: 1,
        stateHash: await computePrincipalStateHash(initialGroupPolicy.state),
        keyFingerprint: initialGroupPolicy.state.keyFingerprint,
      },
    ],
    organization: org,
    signedAt,
    signer,
  });
  const res = await postOrganizationGroup({
    actor,
    body: { groupId, initialGroupPolicy, organizationPolicy },
    organizationId: org.organizationId,
    raw: true,
  });
  expect(res.status).toBe(200);
  return { groupId, org };
}

async function buildSignedCompoundCommit(input: {
  actor: TestUser;
  groupId: string;
  signedAt: string;
  signer: DirectorySignerSpec;
}) {
  const org = await loadDefaultOrganization(input.actor.userId);
  const admin = await getCurrentPrincipalState("group", org.adminGroupId, db);
  const groupState = await getCurrentPrincipalState("group", input.groupId, db);
  invariant(admin && groupState, "expected admin and group states");
  const groupBundle = await getPrincipalPolicyForStateWithExecutor(
    db,
    groupState,
  );
  const groupPolicy = await signPrincipalStateBundle({
    principalType: "group",
    principalId: input.groupId,
    version: groupState.version + 1,
    prevStateHash: groupState.stateHash,
    keyEpoch: groupState.keyEpoch,
    encapsulationPublicKey: groupState.encapsulationPublicKey,
    keyFingerprint: groupState.keyFingerprint,
    members: groupBundle.currentProjection.map(({ userId }) => ({ userId })),
    projection: groupBundle.currentProjection,
    grants: [],
    externalAuthority: {
      keyEpoch: admin.keyEpoch,
      keyFingerprint: admin.keyFingerprint,
      principalId: admin.principalId,
      principalType: "group",
      stateHash: admin.stateHash,
      version: admin.version,
    },
    payloadCiphertext: groupBundle.currentPayload.ciphertext,
    signedAt: input.signedAt,
    ...(input.signer.signerDeviceId !== undefined
      ? { signerDeviceId: input.signer.signerDeviceId }
      : {}),
    signerUserId: input.actor.userId,
    signerUserKeyFingerprint: input.signer.signerFingerprint,
    signingPrivateKey: input.signer.signingPrivateKey,
    memberEnvelopes: groupBundle.currentMemberEnvelopes.envelopes,
  });
  const nextHead = {
    principalType: "group" as const,
    principalId: input.groupId,
    version: groupPolicy.state.version,
    keyEpoch: groupPolicy.state.keyEpoch,
    stateHash: await computePrincipalStateHash(groupPolicy.state),
    keyFingerprint: groupPolicy.state.keyFingerprint,
  };
  const currentHeads = await loadAuthoritativeOrganizationGroupHeads({
    executor: db,
    organizationId: org.organizationId,
  });
  const { organizationPolicy } = await signDirectoryPolicySuccessor({
    actor: input.actor,
    groupHeads: currentHeads.map((head) =>
      head.principalId === nextHead.principalId ? nextHead : head,
    ),
    organization: org,
    signedAt: input.signedAt,
    signer: input.signer,
  });
  return { org, body: { groupPolicy, organizationPolicy } };
}

test("active device commits policy, removed device is refused on new states while replay and history remain valid", async () => {
  const actor = await registeredUser();
  const secondary = await enrollSecondDevice(actor);
  const { groupId, org } = await createEmptyCustomGroup(actor, secondary);
  const commit = (body: Record<string, unknown>) =>
    submitPolicyCommitRequest({
      token: actor.token,
      organizationId: org.organizationId,
      groupId,
      body,
    });

  const first = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-01T12:00:00.000Z",
    signer: secondary,
  });
  expect((await commit(first.body)).status).toBe(200);

  await commitDeviceChange(actor, {
    removeDeviceId: secondary.device.deviceId,
    signedAt: "2026-09-02T00:00:00.000Z",
  });

  // Exact replay of the state committed before removal stays idempotent.
  expect((await commit(first.body)).status).toBe(200);

  // A new successor signed by the removed device is rejected with 403.
  const afterRemoval = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-03T12:00:00.000Z",
    signer: secondary,
  });
  expect((await commit(afterRemoval.body)).status).toBe(403);

  // Root successor building on the removed device's historical state succeeds.
  const rootNext = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-04T12:00:00.000Z",
    signer: rootSigner(actor),
  });
  expect((await commit(rootNext.body)).status).toBe(200);
});

test("root key cannot claim a device signer name and device key cannot claim root", async () => {
  const actor = await registeredUser();
  const secondary = await enrollSecondDevice(actor);
  const { groupId, org } = await createEmptyCustomGroup(
    actor,
    rootSigner(actor),
  );
  const commit = (body: Record<string, unknown>) =>
    submitPolicyCommitRequest({
      token: actor.token,
      organizationId: org.organizationId,
      groupId,
      body,
    });

  const rootSpoof = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-05T12:00:00.000Z",
    signer: rootSigner(actor, secondary.signerDeviceId),
  });
  expect((await commit(rootSpoof.body)).status).toBe(403);

  const deviceSpoof = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-05T12:01:00.000Z",
    signer: { ...secondary, signerDeviceId: "root" },
  });
  expect((await commit(deviceSpoof.body)).status).toBe(403);
});
