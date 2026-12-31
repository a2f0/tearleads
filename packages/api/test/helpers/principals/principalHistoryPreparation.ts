import { db } from "@tearleads/api-shared/postgres";
import {
  principalMemberEnvelopes,
  principalMembershipProjection,
  principalStatePayloads,
  principalStates,
  users,
} from "@tearleads/api-shared/schema";
import {
  generateKemSeedAndKeyPair,
  type PrincipalStateExternalAuthority,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createPolicySigner,
  policyMember,
  signPolicyState,
} from "@tearleads/crypto/principal-policy-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import { loadCurrentUserDeviceHead } from "../../../src/access/read/userDeviceHeads";
import { seedGenesisUserDeviceState } from "../auth/userDeviceStateFixtures";
import { createPrincipalMemberEnvelopes } from "./principalMemberEnvelopes";

export async function principalHistoryPreparationFixture(
  options: {
    readonly versions?: number;
    readonly currentArtifacts?: boolean;
    readonly signer?: Awaited<ReturnType<typeof createPolicySigner>>;
    readonly externalAuthority?: PrincipalStateExternalAuthority;
    readonly initiallyOrdinaryMember?: boolean;
  } = {},
) {
  const signer =
    options.signer ?? (await createPolicySigner(crypto.randomUUID()));
  const userKey = signer.kemKeyPair;
  await db
    .insert(users)
    .values({
      id: signer.userId,
      fingerprint: signer.signingKeyFingerprint,
      signingPublicKey: bytesToBase64(signer.signingPublicKey),
      encapsulationPublicKey: bytesToBase64(userKey.publicKey),
      encapsulationKeyFingerprint: await toFingerprint(userKey.publicKey),
      defaultOrganizationId: crypto.randomUUID(),
    })
    .onConflictDoNothing();
  if (!(await loadCurrentUserDeviceHead(db, signer.userId))) {
    await seedGenesisUserDeviceState({
      userId: signer.userId,
      signingPublicKey: signer.signingPublicKey,
      signingPrivateKey: signer.signingPrivateKey,
      encapsulationPublicKey: userKey.publicKey,
    });
  }
  const principalId = crypto.randomUUID();
  const principalKeyPair = generateKemSeedAndKeyPair();
  const ordinary = await createPolicySigner(crypto.randomUUID(), {
    identityTrustDomain: signer.identityTrustDomain,
  });
  if (options.initiallyOrdinaryMember) {
    await db.insert(users).values({
      id: ordinary.userId,
      fingerprint: ordinary.signingKeyFingerprint,
      signingPublicKey: bytesToBase64(ordinary.signingPublicKey),
      encapsulationPublicKey: bytesToBase64(ordinary.kemKeyPair.publicKey),
      encapsulationKeyFingerprint: ordinary.encapsulationKeyFingerprint,
      defaultOrganizationId: crypto.randomUUID(),
    });
    await seedGenesisUserDeviceState({
      userId: ordinary.userId,
      signingPublicKey: ordinary.signingPublicKey,
      signingPrivateKey: ordinary.signingPrivateKey,
      encapsulationPublicKey: ordinary.kemKeyPair.publicKey,
    });
  }
  const entries: Awaited<ReturnType<typeof signPolicyState>>[] = [];
  for (let version = 1; version <= (options.versions ?? 4); version++) {
    const projection = options.externalAuthority
      ? []
      : [
          policyMember(signer, "admin"),
          ...(options.initiallyOrdinaryMember
            ? [policyMember(ordinary, version === 1 ? "member" : "admin")]
            : []),
        ];
    const entry = await signPolicyState({
      signer,
      principalId,
      principalKeyPair,
      members: projection.map(({ userId }) => ({ userId })),
      projection,
      memberEnvelopes: (
        await createPrincipalMemberEnvelopes({
          principalSecretKey: principalKeyPair.secretKey,
          projection,
        })
      ).memberEnvelopes,
      version,
      signedAt: new Date(Date.UTC(2026, 8, 12) + version * 1000).toISOString(),
      prevStateHash: entries.at(-1)?.state.stateHash ?? null,
      externalAuthority: options.externalAuthority ?? null,
    });
    await db.insert(principalStates).values({
      ...entry.state,
      containerGrants: [],
      signedAt: new Date(entry.state.signedAt),
    });
    if (projection.length)
      await db.insert(principalMembershipProjection).values(
        projection.map((member) => ({
          ...member,
          principalType: "group" as const,
          principalId,
          stateHash: entry.state.stateHash,
        })),
      );
    entries.push(entry);
  }
  const head = entries.at(-1)?.state;
  if (!head) throw new Error("Expected history fixture");
  const current = entries.at(-1);
  if (options.currentArtifacts && current) {
    await db.insert(principalStatePayloads).values({
      principalType: current.state.principalType,
      principalId: current.state.principalId,
      stateHash: current.state.stateHash,
      ciphertext: current.payload.ciphertext,
    });
    if (current.memberEnvelopes.length)
      await db.insert(principalMemberEnvelopes).values(
        current.memberEnvelopes.map((envelope) => ({
          ...envelope,
          principalType: head.principalType,
          principalId,
          stateHash: head.stateHash,
          epoch: head.keyEpoch,
        })),
      );
  }
  return { entries, head, signer, principalKeyPair };
}
