import { type ApiDatabase, db } from "@tearleads/api-shared/postgres";
import { groups, organizations, users } from "@tearleads/api-shared/schema";
import {
  computePrincipalStateHash,
  generateKemSeedAndKeyPair,
  type ManagedPrincipalKind,
  type PrincipalContainerGrant,
  toFingerprint,
  unwrapDek,
  type VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type { createTestUser } from "@tearleads/test-utils";
import type {
  CommitOrganizationGroupPolicyRequest,
  CreateOrganizationGroupRequest,
  DeleteOrganizationGroupRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import {
  isCommitOrganizationGroupPolicyResponse,
  type PrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { getCurrentPrincipalState } from "../../src/access/read/principalStateStore";
import { parseOrganizationAuthorityDescriptor } from "../../src/workflows/organizations/organizationAuthorityDescriptor";
import { getPrincipalPolicyForStateWithExecutor } from "../../src/workflows/principals/getCurrentPrincipalPolicy";
import { groupPolicyPayload } from "./groupPolicyPayload";
import { registeredProjection } from "./policyProjection";
import { requestPreparedPrincipalPolicy } from "./principalHistoryRequest";
import { createPrincipalMemberEnvelopes } from "./principalMemberEnvelopes";
import {
  createProjectionWithAdminSigner,
  signPrincipalStateBundle,
} from "./principalState";

function verifiedPrincipalPolicyFromBundle(
  bundle: PrincipalPolicyBundleResponse,
): VerifiedPrincipalPolicy {
  const state = bundle.currentState;
  return {
    principalType: state.principalType,
    principalId: state.principalId,
    version: state.version,
    keyEpoch: state.keyEpoch,
    stateHash: state.stateHash,
    state,
    projection: bundle.currentProjection,
    grants: bundle.currentGrants,
    history: [
      ...bundle.previousStates,
      {
        state,
        projection: bundle.currentProjection,
        grants: bundle.currentGrants,
      },
    ],
    checkpoint: {
      principalType: state.principalType,
      principalId: state.principalId,
      version: state.version,
      stateHash: state.stateHash,
    },
  } as unknown as VerifiedPrincipalPolicy;
}

export async function loadVerifiedPrincipalPolicy(
  database: ApiDatabase,
  principalType: ManagedPrincipalKind,
  principalId: string,
): Promise<VerifiedPrincipalPolicy> {
  return verifiedPrincipalPolicyFromBundle(
    await runGetCurrentPrincipalPolicyWorkflow(
      database,
      principalType,
      principalId,
    ),
  );
}

export async function createSignedPrincipalState(input: {
  groupName?: string;
  externalAuthority?: Parameters<
    typeof signPrincipalStateBundle
  >[0]["externalAuthority"];
  keyEpoch?: number;
  grants?: readonly PrincipalContainerGrant[];
  members: Array<{ userId: string }>;
  /** Overrides the group's encrypted metadata, e.g. to cite another key. */
  payloadCiphertext?: string;
  prevStateHash?: string | null;
  principalKem?: ReturnType<typeof generateKemSeedAndKeyPair>;
  principalId: string;
  principalType: "group" | "organization";
  signedAt?: string;
  signerUserId: string;
  signerUserKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  version?: number;
  projection?: Array<{
    userId: string;
    role: "member" | "admin";
    identityBundleFingerprint?: string;
  }>;
}) {
  const principalKem = input.principalKem ?? generateKemSeedAndKeyPair();
  const projection = await registeredProjection(
    input.projection ??
      (await createProjectionWithAdminSigner(
        input.signerUserId,
        input.members,
      )),
  );
  const { memberEnvelopes, stateMembers } =
    await createPrincipalMemberEnvelopes({
      principalSecretKey: principalKem.secretKey,
      projection,
    });

  return signPrincipalStateBundle({
    principalType: input.principalType,
    principalId: input.principalId,
    version: input.version ?? 1,
    prevStateHash: input.prevStateHash ?? null,
    keyEpoch: input.keyEpoch ?? 1,
    encapsulationPublicKey: bytesToBase64(principalKem.publicKey),
    keyFingerprint: await toFingerprint(principalKem.publicKey),
    members: stateMembers,
    projection,
    grants: [...(input.grants ?? [])],
    externalAuthority: input.externalAuthority ?? null,
    payloadCiphertext:
      input.payloadCiphertext ??
      (input.principalType === "group"
        ? await groupPolicyPayload(
            input.principalId,
            input.members,
            input.groupName,
          )
        : bytesToBase64(
            new TextEncoder().encode(JSON.stringify(input.members)),
          )),
    signedAt:
      input.signedAt ?? new Date("2026-04-08T16:00:00.000Z").toISOString(),
    signerUserId: input.signerUserId,
    signerUserKeyFingerprint: input.signerUserKeyFingerprint,
    signingPrivateKey: input.signingPrivateKey,
    memberEnvelopes,
  });
}

export async function getDefaultOrganizationId(
  userId: string,
): Promise<string> {
  const [user] = await db
    .select({ organizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  invariant(user, "expected registered user");
  return user.organizationId;
}

export async function createPolicyTestGroup(
  ownerUserId: string,
  groupId: string,
): Promise<void> {
  await db.insert(groups).values({
    id: groupId,
    organizationId: await getDefaultOrganizationId(ownerUserId),
  });
}

async function rotatedOrganizationKeying(input: {
  keyEpoch: number;
  projection: readonly { userId: string }[];
}) {
  const organizationKem = generateKemSeedAndKeyPair();
  const { memberEnvelopes, stateMembers } =
    await createPrincipalMemberEnvelopes({
      principalSecretKey: organizationKem.secretKey,
      projection: input.projection,
    });
  return {
    encapsulationPublicKey: bytesToBase64(organizationKem.publicKey),
    keyEpoch: input.keyEpoch,
    keyFingerprint: await toFingerprint(organizationKem.publicKey),
    memberEnvelopes,
    stateMembers,
  };
}

/** The held organization key, kept: retained envelopes, new ones for joiners. */
async function keptOrganizationKeying(input: {
  bundle: PrincipalPolicyBundleResponse;
  projection: readonly { userId: string }[];
  secretKey: Uint8Array;
}) {
  const envelopes = input.bundle.currentMemberEnvelopes.envelopes;
  const organizationSecret = await unwrapDek(
    envelopes.map((envelope) => ({
      keyFingerprint: envelope.memberKeyFingerprint,
      kemCipherText: base64ToBytes(envelope.kemCipherText),
      wrappedKey: base64ToBytes(envelope.wrappedKey),
    })),
    input.secretKey,
  );
  const userIds = new Set(input.projection.map((member) => member.userId));
  const retained = envelopes
    .filter((envelope) => userIds.has(envelope.userId))
    .map(
      ({
        kemCipherText,
        memberKeyFingerprint,
        userDeviceStateHash,
        userId,
        userKeyEpoch,
        wrappedKey,
      }) => ({
        kemCipherText,
        memberKeyFingerprint,
        userDeviceStateHash,
        userId,
        userKeyEpoch,
        wrappedKey,
      }),
    );
  const retainedIds = new Set(retained.map((envelope) => envelope.userId));
  const added = await createPrincipalMemberEnvelopes({
    principalSecretKey: organizationSecret,
    projection: input.projection.filter(
      (member) => !retainedIds.has(member.userId),
    ),
  });
  return {
    encapsulationPublicKey: input.bundle.currentState.encapsulationPublicKey,
    keyEpoch: input.bundle.currentState.keyEpoch,
    keyFingerprint: input.bundle.currentState.keyFingerprint,
    memberEnvelopes: [...retained, ...added.memberEnvelopes],
    stateMembers: input.projection.map((member) => ({
      userId: member.userId,
    })),
  };
}

async function buildOrganizationPolicyForGroupCommit(input: {
  actor: {
    fingerprint: string;
    signing: { signingPrivateKey: Uint8Array };
    userId: string;
  };
  groupPolicy?: PutPrincipalPolicyRequest | undefined;
  /**
   * The signer's KEM secret, to keep the organization key: it opens the held
   * key from the signer's envelope, keeps every retained admin's envelope and
   * wraps the key for added admins. Without it the successor rotates.
   */
  keepKeyWith?: Uint8Array | undefined;
  organizationId: string;
  removedGroupId?: string | undefined;
}) {
  if (
    (input.groupPolicy === undefined) ===
    (input.removedGroupId === undefined)
  ) {
    throw new Error("Exactly one group directory mutation is required");
  }
  const [organization] = await db
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
    })
    .from(organizations)
    .where(eq(organizations.id, input.organizationId))
    .limit(1);
  invariant(organization, "expected organization");
  const organizationState = await getCurrentPrincipalState(
    "organization",
    input.organizationId,
    db,
  );
  invariant(organizationState, "expected organization policy");
  const organizationBundle = await runGetCurrentPrincipalPolicyWorkflow(
    db,
    "organization",
    input.organizationId,
  );
  const organizationProjection =
    input.groupPolicy?.state.principalId === organization.adminGroupId
      ? input.groupPolicy.projection
      : organizationBundle.currentProjection;
  const descriptor = parseOrganizationAuthorityDescriptor(
    organizationBundle.currentPayload.ciphertext,
  );
  invariant(descriptor, "expected organization authority descriptor");
  const groupHeads = input.groupPolicy
    ? [
        ...descriptor.groupHeads.filter(
          (head) => head.principalId !== input.groupPolicy?.state.principalId,
        ),
        {
          principalType: "group" as const,
          principalId: input.groupPolicy.state.principalId,
          version: input.groupPolicy.state.version,
          keyEpoch: input.groupPolicy.state.keyEpoch,
          stateHash: await computePrincipalStateHash(input.groupPolicy.state),
          keyFingerprint: input.groupPolicy.state.keyFingerprint,
        },
      ]
    : descriptor.groupHeads.filter(
        (head) => head.principalId !== input.removedGroupId,
      );
  groupHeads.sort((left, right) =>
    left.principalId.localeCompare(right.principalId),
  );
  const keying = input.keepKeyWith
    ? await keptOrganizationKeying({
        bundle: organizationBundle,
        projection: organizationProjection,
        secretKey: input.keepKeyWith,
      })
    : await rotatedOrganizationKeying({
        keyEpoch: organizationState.keyEpoch + 1,
        projection: organizationProjection,
      });
  return signPrincipalStateBundle({
    principalType: "organization",
    principalId: input.organizationId,
    version: organizationState.version + 1,
    prevStateHash: organizationState.stateHash,
    keyEpoch: keying.keyEpoch,
    encapsulationPublicKey: keying.encapsulationPublicKey,
    keyFingerprint: keying.keyFingerprint,
    members: keying.stateMembers,
    projection: organizationProjection,
    grants: [],
    memberEnvelopes: keying.memberEnvelopes,
    payloadCiphertext: bytesToBase64(
      new TextEncoder().encode(
        JSON.stringify({
          version: 2,
          organizationId: input.organizationId,
          adminGroupId: organization.adminGroupId,
          memberGroupId: organization.memberGroupId,
          groupHeads,
        }),
      ),
    ),
    externalAuthority: null,
    signedAt: new Date("2026-08-11T12:00:00.000Z").toISOString(),
    signerUserId: input.actor.userId,
    signerUserKeyFingerprint: input.actor.fingerprint,
    signingPrivateKey: input.actor.signing.signingPrivateKey,
  });
}

export async function buildOrganizationGroupDeletionRequest(input: {
  actor: Parameters<typeof buildOrganizationPolicyForGroupCommit>[0]["actor"];
  groupId: string;
  keepKeyWith?: Uint8Array | undefined;
  organizationId: string;
}): Promise<DeleteOrganizationGroupRequest> {
  return {
    organizationPolicy: await buildOrganizationPolicyForGroupCommit({
      actor: input.actor,
      keepKeyWith: input.keepKeyWith,
      organizationId: input.organizationId,
      removedGroupId: input.groupId,
    }),
  };
}

export async function withOrganizationGroupDirectoryPolicy(input: {
  actor: Parameters<typeof buildOrganizationPolicyForGroupCommit>[0]["actor"];
  keepKeyWith?: Uint8Array | undefined;
  organizationId: string;
  request: CreateOrganizationGroupRequest;
}) {
  return {
    ...input.request,
    organizationPolicy: await buildOrganizationPolicyForGroupCommit({
      actor: input.actor,
      keepKeyWith: input.keepKeyWith,
      groupPolicy: input.request.initialGroupPolicy,
      organizationId: input.organizationId,
    }),
  };
}

export async function buildOrganizationGroupPolicyCommitRequest(input: {
  actor: Parameters<typeof buildOrganizationPolicyForGroupCommit>[0]["actor"];
  groupPolicy: PutPrincipalPolicyRequest;
  keepKeyWith?: Uint8Array | undefined;
  organizationId: string;
}): Promise<CommitOrganizationGroupPolicyRequest> {
  return {
    groupPolicy: input.groupPolicy,
    organizationPolicy: await buildOrganizationPolicyForGroupCommit(input),
  };
}

export async function submitOrganizationGroupPolicyCommit(input: {
  actor: Parameters<
    typeof buildOrganizationPolicyForGroupCommit
  >[0]["actor"] & {
    token: string;
  };
  groupId: string;
  groupPolicy: PutPrincipalPolicyRequest;
  keepKeyWith?: Uint8Array | undefined;
  organizationId: string;
  request?: (path: string, init: RequestInit) => Response | Promise<Response>;
}): Promise<Response> {
  const request = input.request ?? requestPreparedPrincipalPolicy;
  return request(
    `/organizations/${input.organizationId}/groups/${input.groupId}/policy-commit`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.actor.token}`,
      },
      body: JSON.stringify(
        await buildOrganizationGroupPolicyCommitRequest(input),
      ),
    },
  );
}

/** The unauthorized bundle read tests use to inspect stored policy state. */
export async function runGetCurrentPrincipalPolicyWorkflow(
  database: ApiDatabase,
  principalType: "group" | "organization",
  principalId: string,
): Promise<PrincipalPolicyBundleResponse> {
  return database.transaction(async (tx) => {
    const currentState = await getCurrentPrincipalState(
      principalType,
      principalId,
      tx,
    );
    invariant(currentState, "expected a current principal state");
    return getPrincipalPolicyForStateWithExecutor(tx, currentState);
  });
}

export function toPolicyRequest(
  signedState: Awaited<ReturnType<typeof createSignedPrincipalState>>,
) {
  return {
    state: signedState.state,
    encryptedPayload: signedState.encryptedPayload,
    projection: signedState.projection,
    grants: signedState.grants,
    memberEnvelopes: signedState.memberEnvelopes,
  };
}

export function putGroupPolicy(input: {
  actor: ReturnType<typeof createTestUser>;
  organizationId: string;
  principalId: string;
  signedState: Awaited<ReturnType<typeof createSignedPrincipalState>>;
}) {
  return submitOrganizationGroupPolicyCommit({
    actor: input.actor,
    groupId: input.principalId,
    groupPolicy: toPolicyRequest(input.signedState),
    organizationId: input.organizationId,
  });
}

export async function readCommittedGroupPolicy(response: Response) {
  const body = await response.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(body),
    "expected compound principal policy response",
  );
  return body.groupPolicy;
}
