import { bytesToBase64 } from "@tearleads/encoding";
import { generateKemSeedAndKeyPair } from "../encapsulation/generateKeyPair";
import { createPolicySigner } from "../keying/principalPolicy/principalPolicyTestFixtures";
import { toFingerprint } from "../primitives/fingerprint";
import { generateSigningSeedAndKeyPair } from "../signing/generateKeyPair";
import {
  buildPrincipalStateSigningInput,
  derivePrincipalProjectionMembers,
} from "./principalState";
import type { PrincipalStateHeaderInput } from "./principalStateTypes";

/**
 * A group's first state, unsigned, and the keys it names. Its members are
 * projected as plain members unless `fields` gives the projection.
 */
export async function createPrincipalStateInput(
  fields: Partial<PrincipalStateHeaderInput> = {},
  signing: {
    readonly signingPrivateKey: Uint8Array;
    readonly signingPublicKey: Uint8Array;
  } = generateSigningSeedAndKeyPair(),
) {
  const { publicKey } = generateKemSeedAndKeyPair();
  const { signingPrivateKey, signingPublicKey } = signing;
  const members = fields.members ?? [];
  const signingInput = await buildPrincipalStateSigningInput({
    principalType: "group",
    principalId: crypto.randomUUID(),
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    encapsulationPublicKey: bytesToBase64(publicKey),
    keyFingerprint: await toFingerprint(publicKey),
    members,
    memberEnvelopes: [],
    grants: [],
    payloadCiphertext: "ciphertext",
    externalAuthority: null,
    signedAt: "2026-04-07T12:00:00.000Z",
    signerDeviceId: "root",
    signerUserId: crypto.randomUUID(),
    signerUserKeyFingerprint: await toFingerprint(signingPublicKey),
    ...fields,
    projection:
      fields.projection ??
      derivePrincipalProjectionMembers(
        await Promise.all(
          members.map(({ userId }) => createPolicySigner(userId)),
        ),
      ),
  });
  return { publicKey, signingPrivateKey, signingPublicKey, signingInput };
}
