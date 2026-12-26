import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  computePrincipalStateHash,
  generateKemSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import {
  buildSignedPrincipalState,
  createSignedPrincipalSigner,
  storeSignedPrincipalState,
} from "../../../test/helpers/accessWrite/principalStateFixtures";
import { storePrincipalState as storeVerifiedPrincipalState } from "../../../test/helpers/principalState";
import { getCurrentPrincipalState } from "../read/principalStateStore";

test("storeVerifiedPrincipalState persists signed state and epoch key", async () => {
  const { publicKey } = generateKemSeedAndKeyPair();
  const signer = await createSignedPrincipalSigner();
  const principalId = crypto.randomUUID();
  const secondMemberId = (await createSignedPrincipalSigner()).signerUserId;
  const signedState = await buildSignedPrincipalState({
    principalType: "group",
    principalId,
    kemPublicKey: publicKey,
    members: [{ userId: signer.signerUserId }, { userId: secondMemberId }],
    projection: [
      { userId: signer.signerUserId, role: "admin" },
      { userId: secondMemberId, role: "member" },
    ],
    signedAt: new Date("2026-04-07T12:00:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });

  const storedState = await storeVerifiedPrincipalState(signedState, db);

  expect(storedState.stateHash).toBe(
    await computePrincipalStateHash(signedState.state),
  );
  expect(storedState.memberCount).toBe(2);
  expect(storedState.membershipMode).toBe("projection");

  const currentState = await getCurrentPrincipalState("group", principalId, db);
  expect(currentState?.stateHash).toBe(storedState.stateHash);
  expect(currentState?.keyEpoch).toBe(1);

  // The current state's key is the principal's recipient key.
  expect(currentState?.keyFingerprint).toBe(await toFingerprint(publicKey));

  const repeatedState = await storeVerifiedPrincipalState(signedState, db);
  expect(repeatedState.stateHash).toBe(storedState.stateHash);
});

test("storeVerifiedPrincipalState rejects same-version state hash conflicts", async () => {
  const signer = await createSignedPrincipalSigner();
  const { publicKey } = generateKemSeedAndKeyPair();
  const principalId = crypto.randomUUID();

  await storeSignedPrincipalState({
    principalType: "group",
    principalId,
    kemPublicKey: publicKey,
    signedAt: new Date("2026-04-07T12:10:00.000Z").toISOString(),
    signer,
    signingPrivateKey: signer.signingPrivateKey,
  });

  await expect(
    storeSignedPrincipalState({
      principalType: "group",
      principalId,
      kemPublicKey: publicKey,
      signedAt: new Date("2026-04-07T12:11:00.000Z").toISOString(),
      signer,
      signingPrivateKey: signer.signingPrivateKey,
    }),
  ).rejects.toThrow("Principal state version conflict");
});
