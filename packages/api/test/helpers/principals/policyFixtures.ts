import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type {
  generateKemSeedAndKeyPair,
  PrincipalContainerGrant,
  PrincipalProjectionMember,
  PrincipalStateExternalAuthority,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { TestUser } from "@tearleads/test-utils";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import {
  isPrincipalPolicyBundleResponse,
  type PrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import { getCurrentPrincipalState } from "../../../src/access/read/principalStateStore";
import { routeApp } from "../../../src/routeApp";
import { getPrincipalPolicyForStateWithExecutor } from "../../../src/workflows/principals/getCurrentPrincipalPolicy";
import {
  createPolicyTestGroup,
  createSignedPrincipalState,
  getDefaultOrganizationId,
  putGroupPolicy,
  readCommittedGroupPolicy,
} from "../principalPolicy";
import {
  loadOrganizationGroups,
  signPrincipalPolicyBundle,
} from "../principalPolicyFixture";

function requireValue<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}

export function signGroupPolicyForActor(
  input: Omit<
    Parameters<typeof createSignedPrincipalState>[0],
    | "members"
    | "principalType"
    | "signerUserId"
    | "signerUserKeyFingerprint"
    | "signingPrivateKey"
  > & {
    readonly actor: TestUser;
    readonly members?: Array<{ userId: string }>;
  },
) {
  const { actor, members: explicitMembers, ...rest } = input;
  const members = explicitMembers ??
    rest.projection?.map(({ userId }) => ({ userId })) ?? [
      { userId: actor.userId },
    ];
  return createSignedPrincipalState({
    ...rest,
    principalType: "group",
    members,
    signerUserId: actor.userId,
    signerUserKeyFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
  });
}

export async function seedGroupPolicy(input: {
  readonly actor: TestUser;
  readonly organizationId?: string;
  readonly principalId?: string;
  readonly principalKem?: ReturnType<typeof generateKemSeedAndKeyPair>;
  readonly projection?: Array<{
    userId: string;
    role: "member" | "admin";
    identityBundleFingerprint?: string;
  }>;
}) {
  const principalId = input.principalId ?? crypto.randomUUID();
  await createPolicyTestGroup(input.actor.userId, principalId);
  const organizationId =
    input.organizationId ??
    (await getDefaultOrganizationId(input.actor.userId));
  const signedState = await signGroupPolicyForActor({
    actor: input.actor,
    principalId,
    ...(input.principalKem !== undefined
      ? { principalKem: input.principalKem }
      : {}),
    ...(input.projection !== undefined ? { projection: input.projection } : {}),
  });
  const response = await putGroupPolicy({
    actor: input.actor,
    organizationId,
    principalId,
    signedState,
  });
  expect(response.status).toBe(200);
  const storedPolicy = await readCommittedGroupPolicy(response);
  return {
    head: storedPolicy.head,
    organizationId,
    principalId,
    signedState,
    storedPolicy,
  };
}

export function requestGroupPolicy(
  actor: Pick<TestUser, "token">,
  principalId: string,
): Promise<Response> | Response {
  return routeApp.request(`/principals/group/${principalId}/policy`, {
    method: "GET",
    headers: { Authorization: `Bearer ${actor.token}` },
  });
}

export async function getGroupPolicyBundle(
  actor: Pick<TestUser, "token">,
  principalId: string,
): Promise<PrincipalPolicyBundleResponse> {
  const response = await requestGroupPolicy(actor, principalId);
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (!isPrincipalPolicyBundleResponse(body)) {
    throw new Error("expected principal policy bundle response");
  }
  return body;
}

export async function putReservedGroupSuccessor(input: {
  readonly actor: TestUser;
  readonly groupKind: "admin" | "member";
  readonly organizationId: string;
  readonly projection: Array<{
    userId: string;
    role: "member" | "admin";
    identityBundleFingerprint?: string;
  }>;
}) {
  const groups = await loadOrganizationGroups(input.organizationId);
  const groupId =
    input.groupKind === "admin" ? groups.adminGroupId : groups.memberGroupId;
  const currentState = requireValue(
    await getCurrentPrincipalState("group", groupId, db),
    `expected current ${input.groupKind} group state`,
  );
  const signedState = await signGroupPolicyForActor({
    actor: input.actor,
    principalId: groupId,
    version: currentState.version + 1,
    prevStateHash: currentState.stateHash,
    keyEpoch: currentState.keyEpoch + 1,
    projection: input.projection,
  });
  const response = await putGroupPolicy({
    actor: input.actor,
    organizationId: input.organizationId,
    principalId: groupId,
    signedState,
  });
  return { currentState, groupId, response, signedState };
}

export async function signPolicySuccessorBundle(input: {
  readonly actor: TestUser;
  readonly currentState: {
    readonly keyEpoch: number;
    readonly stateHash: string;
    readonly version: number;
  };
  readonly externalAuthority?: PrincipalStateExternalAuthority | null;
  readonly grants?: readonly PrincipalContainerGrant[];
  readonly payloadCiphertext?: string;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly projection: readonly PrincipalProjectionMember[];
  readonly signedAt?: string;
}) {
  return signPrincipalPolicyBundle({
    actor: input.actor,
    externalAuthority: input.externalAuthority ?? null,
    grants: input.grants ?? [],
    keyEpoch: input.currentState.keyEpoch + 1,
    payloadCiphertext:
      input.payloadCiphertext ??
      bytesToBase64(
        new TextEncoder().encode(
          JSON.stringify(input.projection.map(({ userId }) => ({ userId }))),
        ),
      ),
    prevStateHash: input.currentState.stateHash,
    principalId: input.principalId,
    principalType: input.principalType,
    projection: input.projection,
    signedAt: input.signedAt ?? "2026-04-08T16:00:00.000Z",
    version: input.currentState.version + 1,
  });
}

export async function putOrganizationPolicyCommit(input: {
  readonly actor: TestUser;
  readonly organizationId: string;
  readonly organizationPolicy: PutPrincipalPolicyRequest;
}): Promise<Response> {
  const { adminGroupId } = await loadOrganizationGroups(input.organizationId);
  const adminState = requireValue(
    await getCurrentPrincipalState("group", adminGroupId, db),
    "expected Admins policy",
  );
  const adminPolicy = await getPrincipalPolicyForStateWithExecutor(
    db,
    adminState,
  );
  return routeApp.request(
    `/organizations/${input.organizationId}/groups/${adminGroupId}/policy-commit`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.actor.token}`,
      },
      body: JSON.stringify({
        groupPolicy: {
          state: adminPolicy.currentState,
          encryptedPayload: adminPolicy.currentPayload,
          projection: adminPolicy.currentProjection,
          grants: adminPolicy.currentGrants,
          memberEnvelopes: adminPolicy.currentMemberEnvelopes.envelopes,
        },
        organizationPolicy: input.organizationPolicy,
      }),
    },
  );
}
