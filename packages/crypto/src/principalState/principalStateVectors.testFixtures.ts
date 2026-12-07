import { spyOn } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { pqcClient } from "../primitives/pqcClient";
import { verifyHistorySignature } from "../signing/verifiedHistorySignature";

/*
 * What the principal and organization vector tests share: a principal state
 * to vary, and a stand-in for signature mathematics.
 *
 * A vector holds no real signature. A verifier's answer is recorded twice,
 * with every signature it asks about said to verify and with every one said
 * not to, together with what it asked about. The port is held to both: it
 * names the same signatures over the same bytes, and answers the same when
 * they hold and when they do not.
 */

/** A principal's ML-KEM-1024 public key: any 1568 bytes are one. */
const ENCAPSULATION_PUBLIC_KEY = new Uint8Array(1568).fill(7);
export const ENCAPSULATION_PUBLIC_KEY_BASE64 = bytesToBase64(
  ENCAPSULATION_PUBLIC_KEY,
);
/** SHA-256 of that key. */
export const ENCAPSULATION_KEY_FINGERPRINT =
  "68d3e3e79eb4fe0284e6850a7d9580908b4ced5ef8b2cb05d47d84712a8c5e1e";

/** A state every check accepts. */
export const acceptedState = {
  principalType: "group",
  principalId: "group-1",
  version: 7,
  prevStateHash: "cd".repeat(32),
  keyEpoch: 2,
  encapsulationPublicKey: ENCAPSULATION_PUBLIC_KEY_BASE64,
  keyFingerprint: ENCAPSULATION_KEY_FINGERPRINT,
  membershipMode: "projection",
  membershipRoot: "membership-root",
  memberEnvelopesRoot: "member-envelopes-root",
  projectionRoot: "projection-root",
  grantRoot: "grant-root",
  payloadCiphertextHash: "payload-ciphertext-hash",
  memberCount: 2,
  grantCount: 1,
  externalAuthority: null,
  signedAt: "2026-04-07T12:00:00.000Z",
  signerDeviceId: "root",
  signerUserId: "user-1",
  signerUserKeyFingerprint: "ef".repeat(32),
};

/**
 * The accepted state with a key of three bytes. Every check before the key's
 * accepts it, and the key's refuses it for its length, so a vector of it
 * shows what those checks decide in a line a fifth as long.
 */
export const shortKeyState = {
  ...acceptedState,
  encapsulationPublicKey: "AAAA",
  keyFingerprint: "ab".repeat(32),
};

/** An external authority every check accepts. */
export const acceptedAuthority = {
  principalType: "group",
  principalId: "admins-1",
  version: 3,
  keyEpoch: 2,
  stateHash: "12".repeat(32),
  keyFingerprint: "34".repeat(32),
};

/** What a verifier asked the signature mathematics about. */
interface AskedSignature {
  readonly message: string;
  readonly signatureBytes: number;
  readonly publicKeyBytes: number;
}

/**
 * Runs `run` with every ML-DSA-87 signature said to verify, or said not to,
 * and returns its value with what it asked about. No signature is remembered
 * from one run to the next.
 */
export async function withSignaturesSaidTo<T>(
  verify: boolean,
  run: () => T | Promise<T>,
): Promise<{ value: T; asked: AskedSignature[] }> {
  const asked: AskedSignature[] = [];
  const seam = spyOn(pqcClient, "mlDsa87Verify").mockImplementation(
    (request) => {
      asked.push({
        message: new TextDecoder().decode(request?.message),
        signatureBytes: request?.signature?.length ?? 0,
        publicKeyBytes: request?.publicKey?.length ?? 0,
      });
      return {
        $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
        valid: verify,
      };
    },
  );
  verifyHistorySignature.clear();
  try {
    return { value: await run(), asked };
  } finally {
    seam.mockRestore();
    verifyHistorySignature.clear();
  }
}

/** A signature of `bytes` bytes, in canonical base64. */
export function signatureOf(bytes: number): string {
  return bytesToBase64(new Uint8Array(bytes).fill(5));
}
