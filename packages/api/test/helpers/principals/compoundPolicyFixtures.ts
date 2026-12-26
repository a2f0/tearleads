import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { generateKemSeedAndKeyPair, toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { TestUser } from "@tearleads/test-utils";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  getCurrentPrincipalState,
  type StoredPrincipalState,
} from "../../../src/access/read/principalStateStore";
import { replaceCurrentPrincipalMemberEnvelopesInTransaction } from "../../../src/access/write/principalMemberEnvelopes";
import { routeApp } from "../../../src/routeApp";
import type { loadAuthoritativeOrganizationGroupHeads } from "../../../src/workflows/organizations/organizationGroupDirectoryValidation";
import { getPrincipalPolicyForStateWithExecutor } from "../../../src/workflows/principals/getCurrentPrincipalPolicy";
import { schedulePrincipalHistoryPreparation } from "../../../src/workflows/principals/principalHistoryScheduler";
import { createPrincipalMemberEnvelopes } from "../principalMemberEnvelopes";
import { getDefaultOrganizationId } from "../principalPolicy";
import { loadOrganizationGroups } from "../principalPolicyFixture";
import {
  signPrincipalStateBundle,
  storePrincipalState,
} from "../principalState";

export interface DirectorySignerSpec {
  readonly signerDeviceId?: string;
  readonly signerFingerprint: string;
  readonly signingPrivateKey: Uint8Array;
}

export interface DefaultOrganizationGroups {
  readonly adminGroupId: string;
  readonly memberGroupId: string;
  readonly organizationId: string;
}

export async function loadDefaultOrganization(
  userId: string,
): Promise<DefaultOrganizationGroups> {
  const organizationId = await getDefaultOrganizationId(userId);
  const { adminGroupId, memberGroupId } =
    await loadOrganizationGroups(organizationId);
  return { adminGroupId, memberGroupId, organizationId };
}

export async function signDirectoryPolicySuccessor(input: {
  readonly actor: TestUser;
  readonly groupHeads: Awaited<
    ReturnType<typeof loadAuthoritativeOrganizationGroupHeads>
  >;
  readonly organization: DefaultOrganizationGroups;
  readonly signedAt: string;
  readonly signer?: DirectorySignerSpec;
}) {
  const orgState = await getCurrentPrincipalState(
    "organization",
    input.organization.organizationId,
    db,
  );
  if (!orgState) {
    throw new Error("expected organization policy state");
  }
  const orgBundle = await getPrincipalPolicyForStateWithExecutor(db, orgState);
  const orgKem = generateKemSeedAndKeyPair();
  const { memberEnvelopes, stateMembers } =
    await createPrincipalMemberEnvelopes({
      principalSecretKey: orgKem.secretKey,
      projection: orgBundle.currentProjection,
    });
  return {
    previousOrganizationStateHash: orgState.stateHash,
    organizationPolicy: await signPrincipalStateBundle({
      principalType: "organization",
      principalId: input.organization.organizationId,
      version: orgState.version + 1,
      prevStateHash: orgState.stateHash,
      keyEpoch: orgState.keyEpoch + 1,
      encapsulationPublicKey: bytesToBase64(orgKem.publicKey),
      keyFingerprint: await toFingerprint(orgKem.publicKey),
      members: stateMembers,
      projection: orgBundle.currentProjection,
      grants: [],
      externalAuthority: null,
      payloadCiphertext: bytesToBase64(
        new TextEncoder().encode(
          JSON.stringify({
            version: 2,
            organizationId: input.organization.organizationId,
            adminGroupId: input.organization.adminGroupId,
            memberGroupId: input.organization.memberGroupId,
            groupHeads: input.groupHeads,
          }),
        ),
      ),
      signedAt: input.signedAt,
      ...(input.signer?.signerDeviceId !== undefined
        ? { signerDeviceId: input.signer.signerDeviceId }
        : {}),
      signerUserId: input.actor.userId,
      signerUserKeyFingerprint:
        input.signer?.signerFingerprint ?? input.actor.fingerprint,
      signingPrivateKey:
        input.signer?.signingPrivateKey ??
        input.actor.signing.signingPrivateKey,
      memberEnvelopes,
    }),
  };
}

export function submitPolicyCommitRequest(input: {
  readonly body: unknown;
  readonly groupId: string;
  readonly organizationId: string;
  readonly token: string;
}): Promise<Response> | Response {
  return routeApp.request(
    `/organizations/${input.organizationId}/groups/${input.groupId}/policy-commit`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.token}`,
      },
      body: JSON.stringify(input.body),
    },
  );
}

export async function expectPrincipalStateHashes(
  expectations: ReadonlyArray<{
    readonly principalId: string;
    readonly principalType: "group" | "organization";
    readonly stateHash: string;
  }>,
): Promise<void> {
  for (const item of expectations) {
    expect(
      await getCurrentPrincipalState(item.principalType, item.principalId, db),
    ).toMatchObject({ stateHash: item.stateHash });
  }
}

/**
 * Fills the documented two workers and 64 waiting slots with distinct
 * principals while `action` runs, then releases and drains the queue.
 */
export async function runWithSaturatedPreparationQueue<T>(
  head: StoredPrincipalState,
  action: () => Promise<T>,
): Promise<T> {
  const gate = Promise.withResolvers<void>();
  const waiting = Array.from({ length: 66 }, (_, index) =>
    schedulePrincipalHistoryPreparation(
      db,
      { ...head, principalId: crypto.randomUUID() },
      () => (index < 2 ? gate.promise : Promise.resolve()),
    ).catch((error: unknown) => error),
  );
  try {
    return await action();
  } finally {
    gate.resolve();
    await Promise.all(waiting);
  }
}

export async function advanceStoredOrganizationPolicy(input: {
  readonly organization: PrincipalPolicyBundleResponse;
  readonly organizationId: string;
  readonly payloadCiphertext?: string;
  readonly previous: PrincipalPolicyBundleResponse["currentState"];
  readonly signingPrivateKey: Uint8Array;
}): Promise<PrincipalPolicyBundleResponse["currentState"]> {
  const successor = await signPrincipalStateBundle({
    ...input.previous,
    version: input.previous.version + 1,
    prevStateHash: input.previous.stateHash,
    payloadCiphertext:
      input.payloadCiphertext ?? input.organization.currentPayload.ciphertext,
    members: input.organization.currentProjection.map(({ userId }) => ({
      userId,
    })),
    projection: input.organization.currentProjection,
    grants: input.organization.currentGrants,
    memberEnvelopes: input.organization.currentMemberEnvelopes.envelopes,
    signingPrivateKey: input.signingPrivateKey,
  });
  const stored = await storePrincipalState(successor, db);
  await db.transaction((tx) =>
    replaceCurrentPrincipalMemberEnvelopesInTransaction(
      {
        principalType: "organization",
        principalId: input.organizationId,
        stateHash: stored.stateHash,
        envelopes: input.organization.currentMemberEnvelopes.envelopes,
      },
      tx,
    ),
  );
  return {
    ...input.previous,
    ...successor.state,
    stateHash: stored.stateHash,
  };
}
