import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
} from "../../principalState/principalStateTypes";
import {
  type ArtifactJson,
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import type { PrincipalPolicyExternalAuthority } from "./principalPolicyExternalAuthorityTypes";
import {
  type CrossSignature,
  crossState,
  isObject,
  pick,
  pickFields,
} from "./principalPolicyStateCrossing";
import type {
  PrincipalPolicyCheckpoint,
  PrincipalPolicyMemberEnvelopes,
  PrincipalPolicySignedState,
  PrincipalPolicySignerPublicKey,
  PrincipalPolicyStateChainEntry,
  ReferencedPrincipalHead,
} from "./principalPolicyTypes";

/*
 * How a principal policy chain crosses into `@tearleads/core`: as one
 * artifact that holds the chain and what it is verified against, each value
 * with only the fields the core reads.
 *
 * A principal has no limit on its members or on its history, and a keying
 * request has one. Oversized entries, chains, history pages, references,
 * current artifacts, and bundle histories stream into `@tearleads/core` via
 * `principalPolicyStreamCrossing.ts` and `principalPolicyArtifactStreamCrossing.ts`.
 */

class TooLongToCross extends Error {}

const WHOLE_REQUEST = {
  maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
  refuseOversize: (): never => {
    throw new TooLongToCross();
  },
};

/** `value` as the artifact it crosses as, or null if it is too long to. */
export function artifactIfItFits(
  value: unknown,
  maxLength = MAX_KEYING_ARTIFACT_JSON_LENGTH,
): ArtifactJson | null {
  try {
    return encodeArtifactJson(value, { ...WHOLE_REQUEST, maxLength });
  } catch (error) {
    if (error instanceof TooLongToCross) return null;
    throw error;
  }
}

/**
 * Whether a value declared a list is one. What a caller hands a verifier is
 * what its type declares only by the caller's word.
 */
function isList(value: readonly unknown[]): boolean {
  return Array.isArray(value);
}

/** Each item of a list as `pickItem` leaves it, or another value as it is. */
function pickEach<T>(
  value: readonly T[],
  pickItem: (item: T) => T,
): readonly T[] {
  return isList(value) ? value.map((item) => pickItem(item)) : value;
}

export function pickMember(member: PrincipalProjectionMember) {
  return isObject(member)
    ? {
        userId: member.userId,
        role: member.role,
        identityBundleFingerprint: member.identityBundleFingerprint,
      }
    : member;
}

export function pickGrant(grant: PrincipalContainerGrant) {
  return isObject(grant)
    ? { accessLevel: grant.accessLevel, containerId: grant.containerId }
    : grant;
}

export const HEAD_FIELDS = [
  "principalType",
  "principalId",
  "version",
  "keyEpoch",
  "stateHash",
  "keyFingerprint",
];
export const CHECKPOINT_FIELDS = [
  "principalType",
  "principalId",
  "version",
  "stateHash",
];
export const ENVELOPE_FIELDS = [
  "userId",
  "userDeviceStateHash",
  "userKeyEpoch",
  "memberKeyFingerprint",
  "kemCipherText",
  "wrappedKey",
];

/** One chain entry as it crosses, and what its normalized form is built of. */
export interface CrossedPolicyEntry {
  /** The entry with the fields the core reads, or a value that is no entry. */
  readonly crossed: unknown;
  /** The entry's state as its caller gave it, if the entry is an object. */
  readonly state: PrincipalPolicySignedState | undefined;
  /** The projection's members as they crossed, if it is a list. */
  readonly projection: readonly PrincipalProjectionMember[];
  /** The grants as they crossed, if they are a list. */
  readonly grants: readonly PrincipalContainerGrant[];
}

/**
 * The state, projection, and grants of an entry, each as it crosses, or null
 * if the state must not cross.
 */
function crossParts(
  state: PrincipalPolicySignedState,
  givenProjection: readonly PrincipalProjectionMember[],
  givenGrants: readonly PrincipalContainerGrant[],
  crossSignature?: CrossSignature,
) {
  const crossedState = crossState(state, crossSignature);
  if (!crossedState) return null;
  const projection = pickEach(givenProjection, pickMember);
  const grants = pickEach(givenGrants, pickGrant);
  const entry: CrossedPolicyEntry = {
    crossed: { state: crossedState.crossed, projection, grants },
    state,
    projection: isList(projection) ? projection : [],
    grants: isList(grants) ? grants : [],
  };
  return { state: crossedState.crossed, projection, grants, entry };
}

/**
 * A chain entry as it crosses, or null if it must not cross. Its state's
 * signature crosses as a verifier that checks it reads it, unless
 * `crossSignature` says otherwise.
 */
export function crossEntry(
  entry: PrincipalPolicyStateChainEntry,
  crossSignature?: CrossSignature,
): CrossedPolicyEntry | null {
  if (!isObject(entry)) {
    return { crossed: entry, state: undefined, projection: [], grants: [] };
  }
  return (
    crossParts(entry.state, entry.projection, entry.grants, crossSignature)
      ?.entry ?? null
  );
}

/** A chain entry and its artifact, or null if it does not fit a request. */
export function crossPolicyChainEntry(
  entry: PrincipalPolicyStateChainEntry,
): (CrossedPolicyEntry & { readonly artifact: ArtifactJson }) | null {
  const crossed = crossEntry(entry);
  const artifact = crossed && artifactIfItFits(crossed.crossed);
  return crossed && artifact ? { ...crossed, artifact } : null;
}

export function pickAuthority(
  authority: PrincipalPolicyExternalAuthority | undefined,
): unknown {
  if (!isObject(authority)) return authority;
  const { states } = authority;
  return {
    currentHead: pick(authority.currentHead, HEAD_FIELDS),
    states: isList(states)
      ? states.map((state) =>
          isObject(state)
            ? {
                head: pick(state.head, HEAD_FIELDS),
                projection: isList(state.projection)
                  ? state.projection.map((member) =>
                      pick(member, ["userId", "role"]),
                    )
                  : state.projection,
              }
            : state,
        )
      : states,
  };
}

export function pickMemberEnvelopes(
  memberEnvelopes: PrincipalPolicyMemberEnvelopes | undefined,
): unknown {
  if (!isObject(memberEnvelopes)) return memberEnvelopes;
  const { envelopes } = memberEnvelopes;
  return {
    ...pickFields(memberEnvelopes, [
      "principalType",
      "principalId",
      "stateHash",
      "epoch",
    ]),
    envelopes: isList(envelopes)
      ? envelopes.map((envelope) => pick(envelope, ENVELOPE_FIELDS))
      : envelopes,
  };
}

/** What `verifyPrincipalPolicyBundle` or `...Snapshot` was given. */
export interface PolicyChainToCross {
  readonly previousStates: readonly PrincipalPolicyStateChainEntry[];
  readonly currentState: PrincipalPolicySignedState;
  readonly currentProjection: readonly PrincipalProjectionMember[];
  readonly currentGrants: readonly PrincipalContainerGrant[];
  readonly signerPublicKeys: readonly PrincipalPolicySignerPublicKey[];
  readonly externalAuthority: PrincipalPolicyExternalAuthority | undefined;
  readonly expectedReference: ReferencedPrincipalHead | undefined;
  readonly localCheckpoint: PrincipalPolicyCheckpoint | null | undefined;
  /** A bundle's current artifacts. A snapshot has none. */
  readonly currentArtifacts?: {
    readonly ciphertext: string;
    readonly memberEnvelopes: PrincipalPolicyMemberEnvelopes;
  };
}

/** A chain as one keying request carries it. */
export interface CrossedPolicyChain {
  readonly policy: ArtifactJson;
  readonly signerPublicKeys: Uint8Array[];
  readonly currentArtifacts: boolean;
  readonly payloadCiphertext: Uint8Array | undefined;
  /** The chain's entries as they crossed, oldest first. */
  readonly entries: readonly CrossedPolicyEntry[];
}

const TEXT_ENCODER = new TextEncoder();

/**
 * A signer's key as it crosses. A key that is no bytes crosses as no key,
 * which the core refuses. Bytes of another realm are bytes.
 */
export function bytesOf(key: unknown): Uint8Array {
  if (key instanceof Uint8Array) return key;
  return ArrayBuffer.isView(key) &&
    Object.prototype.toString.call(key) === "[object Uint8Array]"
    ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
    : new Uint8Array();
}

export function crossSigners(
  signerPublicKeys: readonly PrincipalPolicySignerPublicKey[],
): {
  readonly signers: unknown;
  readonly publicKeys: Uint8Array[];
} {
  if (!isList(signerPublicKeys)) {
    return { signers: signerPublicKeys, publicKeys: [] };
  }
  // One pass: each signer is read once, and a hole reads as no signer.
  const signers: unknown[] = [];
  const publicKeys: Uint8Array[] = [];
  for (let index = 0; index < signerPublicKeys.length; index += 1) {
    const signer = signerPublicKeys[index];
    signers.push(pick(signer, ["userId", "signingKeyFingerprint"]));
    // A key that is no bytes crosses as no key, which the core refuses.
    publicKeys.push(
      bytesOf(isObject(signer) ? signer.signingPublicKey : undefined),
    );
  }
  return { signers, publicKeys };
}

/** The chain's entries before its current one as they cross. */
function crossPrevious(
  previousStates: readonly PrincipalPolicyStateChainEntry[],
): {
  readonly previous: unknown;
  readonly entries: CrossedPolicyEntry[];
} | null {
  if (!isList(previousStates)) {
    return { previous: previousStates, entries: [] };
  }
  const entries: CrossedPolicyEntry[] = [];
  for (const entry of previousStates) {
    const crossed = crossEntry(entry);
    if (!crossed) return null;
    entries.push(crossed);
  }
  return { previous: entries.map(({ crossed }) => crossed), entries };
}

/**
 * The chain as one keying request carries it, or null if it does not fit
 * one: its text, its payload, and its signers' keys together are longer than
 * a request's artifact may be, or one of its states is longer than a state
 * may be.
 */
export function crossPolicyChain(
  chain: PolicyChainToCross,
): CrossedPolicyChain | null {
  const before = crossPrevious(chain.previousStates);
  const current = crossParts(
    chain.currentState,
    chain.currentProjection,
    chain.currentGrants,
  );
  if (!before || !current) return null;
  const { signers, publicKeys } = crossSigners(chain.signerPublicKeys);
  const artifacts = chain.currentArtifacts;
  const ciphertext = artifacts?.ciphertext;
  // What crosses beside the artifact is measured first: a payload or keys
  // too long for a request are not encoded to find that out. UTF-8 is no
  // shorter than the text it encodes.
  const keyBytes = publicKeys.reduce((bytes, key) => bytes + key.byteLength, 0);
  const textLength = typeof ciphertext === "string" ? ciphertext.length : 0;
  if (keyBytes + textLength > MAX_KEYING_ARTIFACT_JSON_LENGTH) return null;
  const payloadCiphertext =
    typeof ciphertext === "string"
      ? TEXT_ENCODER.encode(ciphertext)
      : undefined;
  const room =
    MAX_KEYING_ARTIFACT_JSON_LENGTH -
    keyBytes -
    (payloadCiphertext?.byteLength ?? 0);
  if (room < 0) return null;
  const policy = artifactIfItFits(
    {
      previousStates: before.previous,
      currentState: current.state,
      currentProjection: current.projection,
      currentGrants: current.grants,
      signers,
      externalAuthority: pickAuthority(chain.externalAuthority),
      expectedReference: pick(chain.expectedReference, HEAD_FIELDS),
      localCheckpoint: pick(chain.localCheckpoint, CHECKPOINT_FIELDS),
      currentMemberEnvelopes: pickMemberEnvelopes(artifacts?.memberEnvelopes),
    },
    room,
  );
  if (!policy) return null;
  return {
    policy,
    signerPublicKeys: publicKeys,
    currentArtifacts: artifacts !== undefined,
    payloadCiphertext,
    entries: [...before.entries, current.entry],
  };
}
