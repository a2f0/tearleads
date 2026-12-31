import { db } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import {
  computePrincipalStateHash,
  generateKemSeedAndKeyPair,
  makeVerifiedPrincipalPolicy,
  type PrincipalContainerGrant,
  type PrincipalProjectionMember,
  toFingerprint,
  type VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { signPrincipalStateBundle } from "../principalState";
import { createPrincipalMemberEnvelopes } from "./principalMemberEnvelopes";

export interface PolicySigner {
  readonly fingerprint: string;
  readonly signing: { readonly signingPrivateKey: Uint8Array };
  readonly userId: string;
}

export async function loadOrganizationGroups(organizationId: string): Promise<{
  readonly adminGroupId: string;
  readonly memberGroupId: string;
}> {
  const [organization] = await db
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  invariant(organization, "expected organization row");
  return organization;
}

export async function signPrincipalPolicyBundle(input: {
  readonly actor: PolicySigner;
  readonly externalAuthority?: Parameters<
    typeof signPrincipalStateBundle
  >[0]["externalAuthority"];
  readonly grants: readonly PrincipalContainerGrant[];
  readonly identityTrustDomain?: string | undefined;
  readonly keyEpoch: number;
  readonly payloadCiphertext: string;
  readonly prevStateHash: string | null;
  readonly principalId: string;
  readonly principalKem?: ReturnType<typeof generateKemSeedAndKeyPair>;
  readonly principalType?: "group" | "organization";
  readonly projection: readonly {
    readonly identityBundleFingerprint?: string;
    readonly role: "admin" | "member";
    readonly userId: string;
  }[];
  readonly signedAt: string;
  readonly version: number;
}) {
  const principalKem = input.principalKem ?? generateKemSeedAndKeyPair();
  const { memberEnvelopes, stateMembers } =
    await createPrincipalMemberEnvelopes({
      principalSecretKey: principalKem.secretKey,
      projection: input.projection,
    });
  return signPrincipalStateBundle({
    principalType: input.principalType ?? "group",
    principalId: input.principalId,
    version: input.version,
    prevStateHash: input.prevStateHash,
    keyEpoch: input.keyEpoch,
    encapsulationPublicKey: bytesToBase64(principalKem.publicKey),
    keyFingerprint: await toFingerprint(principalKem.publicKey),
    members: stateMembers,
    projection: [...input.projection],
    grants: [...input.grants],
    ...(input.identityTrustDomain === undefined
      ? {}
      : { identityTrustDomain: input.identityTrustDomain }),
    ...(input.externalAuthority !== undefined
      ? { externalAuthority: input.externalAuthority }
      : {}),
    payloadCiphertext: input.payloadCiphertext,
    signedAt: input.signedAt,
    signerUserId: input.actor.userId,
    signerUserKeyFingerprint: input.actor.fingerprint,
    signingPrivateKey: input.actor.signing.signingPrivateKey,
    memberEnvelopes,
  });
}

export async function deriveVerifiedSuccessorPolicy(input: {
  readonly currentPolicy: VerifiedPrincipalPolicy;
  readonly previousHistory?: NonNullable<VerifiedPrincipalPolicy["history"]>;
  readonly signedState: Pick<
    PutPrincipalPolicyRequest,
    "grants" | "projection" | "state"
  >;
}): Promise<VerifiedPrincipalPolicy> {
  const { currentPolicy, signedState } = input;
  const stateHash = await computePrincipalStateHash(signedState.state);
  const nextState = {
    ...signedState.state,
    stateHash,
    createdAt: signedState.state.signedAt,
  };
  const previousHistory = input.previousHistory ??
    currentPolicy.history ?? [
      {
        state: currentPolicy.state,
        projection: currentPolicy.projection,
        grants: currentPolicy.grants,
      },
    ];
  return makeVerifiedPrincipalPolicy({
    principalType: nextState.principalType,
    principalId: nextState.principalId,
    version: nextState.version,
    keyEpoch: nextState.keyEpoch,
    stateHash,
    state: nextState,
    projection: signedState.projection as PrincipalProjectionMember[],
    grants: signedState.grants,
    history: [
      ...previousHistory,
      {
        state: nextState,
        projection: signedState.projection,
        grants: signedState.grants,
      },
    ],
    checkpoint: {
      principalType: nextState.principalType,
      principalId: nextState.principalId,
      version: nextState.version,
      stateHash,
    },
  });
}
