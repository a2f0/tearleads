import {
  buildPrincipalStateSigningInput,
  computePrincipalStateHash,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  signPrincipalState,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  PrincipalStatePayloadResponse,
  PrincipalStateResponse,
} from "@tearleads/validators/response";

export const DIRECTORY_ORGANIZATION_ID = "organization-1";
const SIGNED_AT = "2026-11-17T00:00:00.000Z";

/** An organization's signed state and the directory payload it commits to. */
export async function signedDirectory(ciphertext: string): Promise<{
  readonly state: PrincipalStateResponse;
  readonly payload: PrincipalStatePayloadResponse;
}> {
  const signing = generateSigningSeedAndKeyPair();
  const { publicKey } = generateKemSeedAndKeyPair();
  const signed = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      principalType: "organization",
      principalId: DIRECTORY_ORGANIZATION_ID,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(publicKey),
      keyFingerprint: await toFingerprint(publicKey),
      members: [{ userId: "user-1" }],
      memberEnvelopes: [],
      projection: [],
      grants: [],
      payloadCiphertext: ciphertext,
      externalAuthority: null,
      signedAt: SIGNED_AT,
      signerDeviceId: "root",
      signerUserId: "user-1",
      signerUserKeyFingerprint: "e".repeat(64),
    }),
    signing.signingPrivateKey,
  );
  const stateHash = await computePrincipalStateHash(signed);
  return {
    state: { ...signed, stateHash, createdAt: SIGNED_AT },
    payload: { ciphertext },
  };
}
