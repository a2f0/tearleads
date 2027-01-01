import { spyOn } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { toFingerprint } from "../../primitives/fingerprint";
import { pqcClient } from "../../primitives/pqcClient";
import { computePrincipalContainerGrantRoot } from "../../principalState/principalContainerGrants";
import { computePrincipalMemberEnvelopesRoot } from "../../principalState/principalMemberEnvelopes";
import {
  computePrincipalMembershipRoot,
  computePrincipalProjectionRoot,
  computePrincipalStateHash,
  computePrincipalStatePayloadCiphertextHash,
} from "../../principalState/principalState";
import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
  PrincipalStateExternalAuthority,
  PrincipalStateMemberEnvelope,
} from "../../principalState/principalStateTypes";
import { signatureOf } from "../../principalState/principalStateVectors.testFixtures";
import { clearPrincipalPolicySignatureCaches } from "./principalPolicySignatures";
import type {
  PrincipalPolicyBundle,
  PrincipalPolicySignedState,
  PrincipalPolicySignerPublicKey,
  PrincipalPolicySnapshot,
  PrincipalPolicyStateChainEntry,
} from "./principalPolicyTypes";

/*
 * What the principal policy vector tests share: policy chains whose hashes
 * and roots agree, built without a signing key, and a stand-in for signature
 * mathematics.
 *
 * A vector holds no real signature. A verifier's answer is recorded with
 * every signature it asks about said to verify, and again with every one said
 * not to, together with what it asked about: the port must name the same
 * signatures over the same bytes and answer the same either way.
 */

const SIGNATURE_BYTES = 4627;
const PUBLIC_KEY_BYTES = 2592;

/** The group the vectors' chains are of. */
export const GROUP = {
  principalId: "group-1",
  principalType: "group",
} as const;

/** A signature that is canonical base64 of a signature's length. */
export const SIGNATURE = signatureOf(SIGNATURE_BYTES);
/** Text that is no signature, and a tenth as long in a vector's line. */
export const NO_SIGNATURE = "c2ln";

/** A signer's key as a vector spells it: `bytes` bytes of `fill`. */
export interface VectorSignerKey {
  readonly userId: unknown;
  readonly signingKeyFingerprint: unknown;
  readonly publicKeyFill: number;
  readonly publicKeyBytes: number;
}

export function publicKeyOf(key: VectorSignerKey): Uint8Array {
  return new Uint8Array(key.publicKeyBytes).fill(key.publicKeyFill);
}

/** The key as a verifier is given it. */
export function signerPublicKeyOf(
  key: VectorSignerKey,
): PrincipalPolicySignerPublicKey {
  return {
    userId: key.userId as string,
    signingKeyFingerprint: key.signingKeyFingerprint as string,
    signingPublicKey: publicKeyOf(key),
  };
}

/** A signer whose fingerprint is of its key. */
export async function vectorSigner(
  userId: string,
  fill: number,
): Promise<
  VectorSignerKey & { userId: string; signingKeyFingerprint: string }
> {
  return {
    userId,
    signingKeyFingerprint: await toFingerprint(
      new Uint8Array(PUBLIC_KEY_BYTES).fill(fill),
    ),
    publicKeyFill: fill,
    publicKeyBytes: PUBLIC_KEY_BYTES,
  };
}

/** A principal's ML-KEM-1024 public key: 1568 bytes of `fill`. */
async function principalKey(fill: number) {
  const key = new Uint8Array(1568).fill(fill);
  return {
    encapsulationPublicKey: bytesToBase64(key),
    keyFingerprint: await toFingerprint(key),
  };
}

export function member(
  userId: string,
  role: "member" | "admin" = "member",
  fingerprintByte = "ab",
): PrincipalProjectionMember {
  return {
    userId,
    role,
    identityBundleFingerprint: fingerprintByte.repeat(32),
  };
}

/** A member envelope every check accepts. */
export function envelopeOf(
  userId: string,
  fill = 1,
): PrincipalStateMemberEnvelope {
  return {
    userId,
    userDeviceStateHash: "cd".repeat(32),
    userKeyEpoch: 1,
    memberKeyFingerprint: "ef".repeat(32),
    kemCipherText: bytesToBase64(new Uint8Array(1568).fill(fill)),
    wrappedKey: bytesToBase64(new Uint8Array(3168 + 16).fill(fill)),
  };
}

export interface VectorStateInput {
  readonly principalType?: string;
  readonly principalId?: string;
  readonly version: number;
  readonly prevStateHash: string | null | undefined;
  readonly keyEpoch?: number;
  /** The fill byte of the principal's key. Another byte is another key. */
  readonly keyFill?: number;
  readonly projection: readonly PrincipalProjectionMember[];
  /** The members the membership root is of. Defaults to the projection's. */
  readonly members?: readonly { userId: string }[];
  readonly grants?: readonly PrincipalContainerGrant[];
  /** The envelopes the envelope root is of. Defaults to none. */
  readonly envelopes?: readonly PrincipalStateMemberEnvelope[];
  readonly payloadCiphertext?: string;
  readonly externalAuthority?: PrincipalStateExternalAuthority | null;
  readonly signerUserId?: string;
  readonly signerUserKeyFingerprint?: string;
  readonly signature?: string;
  /** Fields replaced before the state is hashed: the hash covers them. */
  readonly signed?: Record<string, unknown>;
  /** Fields replaced after the state is hashed: the hash does not. */
  readonly unsigned?: Record<string, unknown>;
}

export interface VectorEntry {
  readonly state: PrincipalPolicySignedState;
  readonly projection: readonly PrincipalProjectionMember[];
  readonly grants: readonly PrincipalContainerGrant[];
  readonly envelopes: readonly PrincipalStateMemberEnvelope[];
  readonly payloadCiphertext: string;
}

/**
 * A chain entry whose state commits to its projection, grants, envelopes,
 * and payload, and whose `stateHash` is the state's. A state its hash
 * refuses is given a hash of zeros.
 */
export async function vectorEntry(
  input: VectorStateInput,
  signer: { userId: string; signingKeyFingerprint: string },
): Promise<VectorEntry> {
  const projection = [...input.projection];
  const grants = [...(input.grants ?? [])];
  const envelopes = [...(input.envelopes ?? [])];
  const payloadCiphertext = input.payloadCiphertext ?? "payload";
  const unsigned = {
    principalType: input.principalType ?? "group",
    principalId: input.principalId ?? "group-1",
    version: input.version,
    prevStateHash: input.prevStateHash,
    keyEpoch: input.keyEpoch ?? 1,
    ...(await principalKey(input.keyFill ?? 7)),
    membershipMode: "projection",
    membershipRoot: await computePrincipalMembershipRoot(
      input.members
        ? [...input.members]
        : projection.map(({ userId }) => ({ userId })),
    ),
    memberEnvelopesRoot: await computePrincipalMemberEnvelopesRoot(envelopes),
    projectionRoot: await computePrincipalProjectionRoot(projection),
    grantRoot: await computePrincipalContainerGrantRoot(grants),
    payloadCiphertextHash:
      await computePrincipalStatePayloadCiphertextHash(payloadCiphertext),
    memberCount: projection.length,
    grantCount: grants.length,
    externalAuthority: input.externalAuthority ?? null,
    signedAt: `2026-04-26T12:${String(input.version).padStart(2, "0")}:00.000Z`,
    signerDeviceId: "root",
    signerUserId: input.signerUserId ?? signer.userId,
    signerUserKeyFingerprint:
      input.signerUserKeyFingerprint ?? signer.signingKeyFingerprint,
    ...input.signed,
  };
  let stateHash = "00".repeat(32);
  try {
    stateHash = await computePrincipalStateHash(unsigned as never);
  } catch {
    // A state its hash refuses: the vector is of that refusal.
  }
  const state = {
    ...unsigned,
    signature: input.signature ?? NO_SIGNATURE,
    stateHash,
    ...input.unsigned,
  } as PrincipalPolicySignedState;
  return { state, projection, grants, envelopes, payloadCiphertext };
}

export function chainEntry(entry: VectorEntry): PrincipalPolicyStateChainEntry {
  return {
    state: entry.state,
    projection: entry.projection,
    grants: entry.grants,
  };
}

/** The snapshot whose chain is `entries`, oldest first. */
export function snapshotOf(
  entries: readonly VectorEntry[],
): PrincipalPolicySnapshot {
  const current = entries.at(-1);
  if (!current) throw new Error("a snapshot has a current entry");
  return {
    currentState: current.state,
    currentProjection: current.projection,
    currentGrants: current.grants,
    previousStates: entries.slice(0, -1).map(chainEntry),
  };
}

/** The bundle whose chain is `entries`, oldest first. */
export function bundleOf(
  entries: readonly VectorEntry[],
): PrincipalPolicyBundle {
  const current = entries.at(-1);
  if (!current) throw new Error("a bundle has a current entry");
  return {
    ...snapshotOf(entries),
    currentPayload: { ciphertext: current.payloadCiphertext },
    currentMemberEnvelopes: {
      principalType: current.state.principalType,
      principalId: current.state.principalId,
      stateHash: current.state.stateHash,
      epoch: current.state.keyEpoch,
      envelopes: current.envelopes,
    },
  };
}

/** What a verifier asked the signature mathematics about. */
export interface AskedPolicySignature {
  readonly messageHash: string;
  readonly signatureBytes: number;
  readonly publicKeyBytes: number;
}

/**
 * Runs `run` with every ML-DSA-87 signature said to verify, or said not to,
 * alone or in a batch, and returns its value with what it asked about. No
 * signature is remembered from one run to the next.
 */
export async function withPolicySignaturesSaidTo<T>(
  verify: boolean,
  run: () => Promise<T>,
): Promise<{ value: T; asked: AskedPolicySignature[] }> {
  const items: { message: Uint8Array; signature: number; publicKey: number }[] =
    [];
  const note = (item: {
    message?: Uint8Array;
    signature?: Uint8Array;
    publicKey?: Uint8Array;
  }) => {
    items.push({
      message: (item.message ?? new Uint8Array()).slice(),
      signature: item.signature?.length ?? 0,
      publicKey: item.publicKey?.length ?? 0,
    });
  };
  const single = spyOn(pqcClient, "mlDsa87Verify").mockImplementation(
    (request) => {
      note(request ?? {});
      return {
        $typeName: "tearleads.core.v1.MlDsa87VerifyResponse",
        valid: verify,
      };
    },
  );
  const batch = spyOn(pqcClient, "mlDsa87VerifyBatch").mockImplementation(
    (request) => {
      const asked = request?.items ?? [];
      asked.forEach(note);
      return {
        $typeName: "tearleads.core.v1.MlDsa87VerifyBatchResponse",
        allValid: verify,
        results: asked.map(() => verify),
      };
    },
  );
  clearPrincipalPolicySignatureCaches();
  try {
    const value = await run();
    const asked: AskedPolicySignature[] = [];
    for (const item of items) {
      asked.push({
        messageHash: await toFingerprint(item.message),
        signatureBytes: item.signature,
        publicKeyBytes: item.publicKey,
      });
    }
    return { value, asked };
  } finally {
    single.mockRestore();
    batch.mockRestore();
    clearPrincipalPolicySignatureCaches();
  }
}
