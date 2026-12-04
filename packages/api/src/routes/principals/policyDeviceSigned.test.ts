import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizations, users } from "@tearleads/api-shared/schema";
import {
  authorUserDeviceState,
  computePrincipalStateHash,
  createUserKeyEpochSecret,
  deviceSignerName,
  generateKemSeedAndKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { fetchUserDeviceChain } from "../../../test/helpers/api";
import { authenticate } from "../../../test/helpers/authenticate";
import { groupPolicyPayload } from "../../../test/helpers/groupPolicyPayload";
import { createPrincipalMemberEnvelopes } from "../../../test/helpers/principalMemberEnvelopes";
import { signPrincipalStateBundle } from "../../../test/helpers/principalState";
import { registerUser } from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";
import { loadAuthoritativeOrganizationGroupHeads } from "../../workflows/organizations/organizationGroupDirectoryValidation";
import { getPrincipalPolicyForStateWithExecutor } from "../../workflows/principals/getCurrentPrincipalPolicy";

interface SignerSpec {
  readonly signerDeviceId: string;
  readonly signerFingerprint: string;
  readonly signingPrivateKey: Uint8Array;
}

type TestActor = ReturnType<typeof createTestUser>;

async function defaultOrganization(userId: string) {
  const [row] = await db
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
      organizationId: organizations.id,
    })
    .from(users)
    .innerJoin(organizations, eq(organizations.id, users.defaultOrganizationId))
    .where(eq(users.id, userId))
    .limit(1);
  invariant(row, "expected default organization");
  return row;
}

async function commitDeviceChange(
  user: TestActor,
  change: {
    readonly add?: ReturnType<typeof generateUserDeviceKeys>;
    readonly removeDeviceId?: string;
    readonly signedAt: string;
  },
) {
  const chainRes = await fetchUserDeviceChain(user.userId, user.token);
  expect(chainRes.status).toBe(200);
  const served = (await chainRes.json()) as { links: UserDeviceStateLink[] };
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  invariant(verified.ok, "expected valid device chain");
  const authored = await authorUserDeviceState({
    identity,
    progress: verified.value,
    addDevices: change.add
      ? [
          {
            deviceId: change.add.deviceId,
            signingPublicKey: change.add.signingKeyPair.signingPublicKey,
            encapsulationPublicKey: change.add.encapsulationKeyPair.publicKey,
            label: "Secondary",
          },
        ]
      : [],
    removeDeviceIds: change.removeDeviceId ? [change.removeDeviceId] : [],
    keyEpochSecrets: change.removeDeviceId
      ? [user.userKeyEpochSecret, createUserKeyEpochSecret()]
      : [user.userKeyEpochSecret],
    signer: { kind: "root", signingPrivateKey: user.signing.signingPrivateKey },
    signedAt: change.signedAt,
  });
  const res = await routeApp.fetch(
    new Request("http://localhost/auth/device-state", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${user.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(authored.bundle),
    }),
  );
  expect(res.status).toBe(200);
  const stateHash = authored.progress.stateHashes.at(-1);
  invariant(stateHash, "expected stateHash");
  return stateHash;
}

async function enrollSecondDevice(user: TestActor) {
  const device = generateUserDeviceKeys();
  const stateHash = await commitDeviceChange(user, {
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

function rootSigner(actor: TestActor, signerDeviceId = "root"): SignerSpec {
  return {
    signerDeviceId,
    signerFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
  };
}

async function signDirectoryPolicy(input: {
  actor: TestActor;
  groupHeads: Awaited<
    ReturnType<typeof loadAuthoritativeOrganizationGroupHeads>
  >;
  org: Awaited<ReturnType<typeof defaultOrganization>>;
  signedAt: string;
  signer: SignerSpec;
}) {
  const orgState = await getCurrentPrincipalState(
    "organization",
    input.org.organizationId,
    db,
  );
  invariant(orgState, "expected org state");
  const orgBundle = await getPrincipalPolicyForStateWithExecutor(db, orgState);
  const orgKem = generateKemSeedAndKeyPair();
  const { memberEnvelopes, stateMembers } =
    await createPrincipalMemberEnvelopes({
      principalSecretKey: orgKem.secretKey,
      projection: orgBundle.currentProjection,
    });
  return signPrincipalStateBundle({
    principalType: "organization",
    principalId: input.org.organizationId,
    version: orgState.version + 1,
    prevStateHash: orgState.stateHash,
    keyEpoch: orgState.keyEpoch + 1,
    encapsulationPublicKey: bytesToBase64(orgKem.publicKey),
    keyFingerprint: await toFingerprint(orgKem.publicKey),
    members: stateMembers,
    projection: orgBundle.currentProjection,
    grants: [],
    externalAuthority: null,
    payloadCiphertext: Buffer.from(
      JSON.stringify({
        adminGroupId: input.org.adminGroupId,
        groupHeads: input.groupHeads,
        memberGroupId: input.org.memberGroupId,
        organizationId: input.org.organizationId,
        version: 2,
      }),
    ).toString("base64"),
    signedAt: input.signedAt,
    signerDeviceId: input.signer.signerDeviceId,
    signerUserId: input.actor.userId,
    signerUserKeyFingerprint: input.signer.signerFingerprint,
    signingPrivateKey: input.signer.signingPrivateKey,
    memberEnvelopes,
  });
}

async function createEmptyCustomGroup(actor: TestActor, signer: SignerSpec) {
  const org = await defaultOrganization(actor.userId);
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
    signerDeviceId: signer.signerDeviceId,
    signerUserId: actor.userId,
    signerUserKeyFingerprint: signer.signerFingerprint,
    signingPrivateKey: signer.signingPrivateKey,
    memberEnvelopes: [],
  });
  const currentHeads = await loadAuthoritativeOrganizationGroupHeads({
    executor: db,
    organizationId: org.organizationId,
  });
  const organizationPolicy = await signDirectoryPolicy({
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
    org,
    signedAt,
    signer,
  });
  const res = await routeApp.fetch(
    new Request(`http://localhost/organizations/${org.organizationId}/groups`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${actor.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ groupId, initialGroupPolicy, organizationPolicy }),
    }),
  );
  expect(res.status).toBe(200);
  return { groupId, org };
}

async function buildSignedCompoundCommit(input: {
  actor: TestActor;
  groupId: string;
  signedAt: string;
  signer: SignerSpec;
}) {
  const org = await defaultOrganization(input.actor.userId);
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
    signerDeviceId: input.signer.signerDeviceId,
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
  const organizationPolicy = await signDirectoryPolicy({
    actor: input.actor,
    groupHeads: currentHeads.map((head) =>
      head.principalId === nextHead.principalId ? nextHead : head,
    ),
    org,
    signedAt: input.signedAt,
    signer: input.signer,
  });
  return { org, body: { groupPolicy, organizationPolicy } };
}

function submitPolicyCommit(
  token: string,
  orgId: string,
  groupId: string,
  body: Record<string, unknown>,
) {
  return routeApp.fetch(
    new Request(
      `http://localhost/organizations/${orgId}/groups/${groupId}/policy-commit`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    ),
  );
}

test("active device commits policy, removed device is refused on new states while replay and history remain valid", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
  const secondary = await enrollSecondDevice(actor);
  const { groupId, org } = await createEmptyCustomGroup(actor, secondary);

  const first = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-01T12:00:00.000Z",
    signer: secondary,
  });
  expect(
    (
      await submitPolicyCommit(
        actor.token,
        org.organizationId,
        groupId,
        first.body,
      )
    ).status,
  ).toBe(200);

  await commitDeviceChange(actor, {
    removeDeviceId: secondary.device.deviceId,
    signedAt: "2026-09-02T00:00:00.000Z",
  });

  // Exact replay of the state committed before removal stays idempotent.
  expect(
    (
      await submitPolicyCommit(
        actor.token,
        org.organizationId,
        groupId,
        first.body,
      )
    ).status,
  ).toBe(200);

  // A new successor signed by the removed device is rejected with 403.
  const afterRemoval = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-03T12:00:00.000Z",
    signer: secondary,
  });
  expect(
    (
      await submitPolicyCommit(
        actor.token,
        org.organizationId,
        groupId,
        afterRemoval.body,
      )
    ).status,
  ).toBe(403);

  // Root successor building on the removed device's historical state succeeds.
  const rootNext = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-04T12:00:00.000Z",
    signer: rootSigner(actor),
  });
  expect(
    (
      await submitPolicyCommit(
        actor.token,
        org.organizationId,
        groupId,
        rootNext.body,
      )
    ).status,
  ).toBe(200);
});

test("root key cannot claim a device signer name and device key cannot claim root", async () => {
  const actor = createTestUser();
  await registerUser(actor);
  await authenticate(actor);
  const secondary = await enrollSecondDevice(actor);
  const { groupId, org } = await createEmptyCustomGroup(
    actor,
    rootSigner(actor),
  );

  const rootSpoof = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-05T12:00:00.000Z",
    signer: rootSigner(actor, secondary.signerDeviceId),
  });
  expect(
    (
      await submitPolicyCommit(
        actor.token,
        org.organizationId,
        groupId,
        rootSpoof.body,
      )
    ).status,
  ).toBe(403);

  const deviceSpoof = await buildSignedCompoundCommit({
    actor,
    groupId,
    signedAt: "2026-09-05T12:01:00.000Z",
    signer: { ...secondary, signerDeviceId: "root" },
  });
  expect(
    (
      await submitPolicyCommit(
        actor.token,
        org.organizationId,
        groupId,
        deviceSpoof.body,
      )
    ).status,
  ).toBe(403);
});
