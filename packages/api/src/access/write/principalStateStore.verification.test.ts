import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  computePrincipalContainerGrantRoot,
  computePrincipalMemberEnvelopesRoot,
  computePrincipalMembershipRoot,
  computePrincipalProjectionRoot,
  computePrincipalStatePayloadCiphertextHash,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  signPrincipalState as signPrincipalStateHeader,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createPolicySigner,
  policyMember,
} from "@tearleads/crypto/principal-policy-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  buildSignedPrincipalState,
  createSignedPrincipalSigner,
} from "../../../test/helpers/accessWrite/principalStateFixtures";
import { registeredProjection } from "../../../test/helpers/policyProjection";
import { storePrincipalState as storeVerifiedPrincipalState } from "../../../test/helpers/principalState";

test("storeVerifiedPrincipalState rejects invalid signatures", async () => {
  const { signingPrivateKey } = generateSigningSeedAndKeyPair();
  const signer = await createSignedPrincipalSigner();
  const signedState = await buildSignedPrincipalState({
    principalType: "organization",
    signedAt: new Date("2026-04-07T12:00:00.000Z").toISOString(),
    signer,
    signingPrivateKey,
  });

  await expect(storeVerifiedPrincipalState(signedState, db)).rejects.toThrow(
    "Invalid principal state signature",
  );
});

test("storeVerifiedPrincipalState rejects projection roots that do not match the projection", async () => {
  const signer = await createSignedPrincipalSigner();
  const signedState = await buildSignedPrincipalState({
    principalType: "group",
    signedAt: new Date("2026-04-07T12:05:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });
  await expect(
    storeVerifiedPrincipalState(
      {
        ...signedState,
        projection: [
          ...signedState.projection,
          policyMember(await createPolicySigner(crypto.randomUUID())),
        ],
      },
      db,
    ),
  ).rejects.toThrow("Principal state projectionRoot does not match projection");
});

test("storeVerifiedPrincipalState rejects encrypted payloads that do not match the signed header", async () => {
  const signer = await createSignedPrincipalSigner();
  const signedState = await buildSignedPrincipalState({
    principalType: "organization",
    signedAt: new Date("2026-04-07T12:06:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });
  const tamperedCiphertext = JSON.stringify({
    members: [],
    tampered: true,
  });

  await expect(
    storeVerifiedPrincipalState(
      {
        ...signedState,
        encryptedPayload: { ciphertext: tamperedCiphertext },
      },
      db,
    ),
  ).rejects.toThrow(
    "Principal state payloadCiphertextHash does not match encrypted payload",
  );
});

test.each(["memberCount", "grantCount", "grantRoot"] as const)(
  "storeVerifiedPrincipalState rejects signed headers whose %s does not match its projection",
  async (mismatchedArtifact) => {
    const { publicKey } = generateKemSeedAndKeyPair();
    const signer = await createSignedPrincipalSigner();
    const principalId = crypto.randomUUID();
    const projection = await registeredProjection([
      {
        userId: signer.signerUserId,
        role: "admin" as const,
      },
    ]);
    const payloadCiphertext = JSON.stringify({ members: projection });
    const state = await signPrincipalStateHeader(
      {
        principalType: "group",
        principalId,
        version: 1,
        prevStateHash: null,
        keyEpoch: 1,
        encapsulationPublicKey: bytesToBase64(publicKey),
        keyFingerprint: await toFingerprint(publicKey),
        membershipMode: "projection",
        membershipRoot: await computePrincipalMembershipRoot([
          { userId: signer.signerUserId },
        ]),
        memberEnvelopesRoot: await computePrincipalMemberEnvelopesRoot([]),
        projectionRoot: await computePrincipalProjectionRoot(projection),
        grantRoot:
          mismatchedArtifact === "grantRoot"
            ? "0".repeat(64)
            : await computePrincipalContainerGrantRoot([]),
        payloadCiphertextHash:
          await computePrincipalStatePayloadCiphertextHash(payloadCiphertext),
        memberCount:
          mismatchedArtifact === "memberCount"
            ? projection.length + 1
            : projection.length,
        grantCount: mismatchedArtifact === "grantCount" ? 1 : 0,
        externalAuthority: null,
        signedAt: "2026-04-07T12:07:00.000Z",
        signerDeviceId: "root",
        signerUserId: signer.signerUserId,
        signerUserKeyFingerprint: signer.signerUserKeyFingerprint,
      },
      signer.signingPrivateKey,
    );

    await expect(
      storeVerifiedPrincipalState(
        {
          state,
          encryptedPayload: {
            ciphertext: payloadCiphertext,
          },
          projection,
          grants: [],
          memberEnvelopes: [],
        },
        db,
      ),
    ).rejects.toThrow(
      mismatchedArtifact === "memberCount"
        ? "Principal state memberCount does not match projection"
        : mismatchedArtifact === "grantCount"
          ? "Principal state grantCount does not match grant projection"
          : "Principal state grantRoot does not match grant projection",
    );
  },
);
