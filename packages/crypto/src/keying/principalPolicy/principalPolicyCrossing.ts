import { PRINCIPAL_STATE_BOUND } from "../../principalState/principalState";
import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
} from "../../principalState/principalStateTypes";
import { crossedSignature } from "../../principalState/principalStateVerification";
import {
  type ArtifactJson,
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import type { PrincipalPolicyExternalAuthority } from "./principalPolicyExternalAuthorityTypes";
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
 * request has one. A chain that does not fit one request is not sent: its
 * caller verifies it as principalPolicyOversized.ts says.
 */

class TooLongToCross extends Error {}

const WHOLE_REQUEST = {
  maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
  refuseOversize: (): never => {
    throw new TooLongToCross();
  },
};

/** `value` as the artifact it crosses as, or null if it is too long to. */
function artifactIfItFits(value: unknown): ArtifactJson | null {
  try {
    return encodeArtifactJson(value, WHOLE_REQUEST);
  } catch (error) {
    if (error instanceof TooLongToCross) return null;
    throw error;
  }
}

type Fields = Record<string, unknown>;

/**
 * Whether a value has properties to read. The TypeScript verifier read the
 * properties of whatever object it was handed, plain or not, so any object
 * crosses as the fields the core reads of it.
 */
function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null;
}

/** The named fields of a record. */
function pickFields(record: Fields, fields: readonly string[]): Fields {
  const picked: Fields = {};
  for (const field of fields) {
    picked[field] = record[field];
  }
  return picked;
}

/** The named fields of an object, or a value that is not one as it is. */
function pick(value: unknown, fields: readonly string[]): unknown {
  return isObject(value) ? pickFields(value, fields) : value;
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

function pickMember(member: PrincipalProjectionMember) {
  return isObject(member)
    ? {
        userId: member.userId,
        role: member.role,
        identityBundleFingerprint: member.identityBundleFingerprint,
      }
    : member;
}

function pickGrant(grant: PrincipalContainerGrant) {
  return isObject(grant)
    ? { accessLevel: grant.accessLevel, containerId: grant.containerId }
    : grant;
}

const HEAD_FIELDS = [
  "principalType",
  "principalId",
  "version",
  "keyEpoch",
  "stateHash",
  "keyFingerprint",
];
/** The fields of an unsigned state: what `toUnsignedPrincipalState` keeps. */
const UNSIGNED_STATE_FIELDS = [
  "principalType",
  "principalId",
  "version",
  "prevStateHash",
  "keyEpoch",
  "encapsulationPublicKey",
  "keyFingerprint",
  "membershipMode",
  "membershipRoot",
  "memberEnvelopesRoot",
  "projectionRoot",
  "grantRoot",
  "payloadCiphertextHash",
  "memberCount",
  "grantCount",
  "externalAuthority",
  "signedAt",
  "signerDeviceId",
  "signerUserId",
  "signerUserKeyFingerprint",
];
const CHECKPOINT_FIELDS = [
  "principalType",
  "principalId",
  "version",
  "stateHash",
];
const ENVELOPE_FIELDS = [
  "userId",
  "userDeviceStateHash",
  "userKeyEpoch",
  "memberKeyFingerprint",
  "kemCipherText",
  "wrappedKey",
];

/**
 * The most text the fields of a state may hold and still be sure to fit the
 * bound a state has when it crosses alone: escaping writes a code unit as at
 * most six, and a lone surrogate is carried once more.
 */
const SHORT_STATE_TEXT = 8 * 1024;

/** The code units of a scalar's text, or null for a value that is not one. */
function scalarText(value: unknown): number | null {
  if (typeof value === "string") return value.length;
  return value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? 0
    : null;
}

/**
 * How much text the fields of `record` hold, or null if one of them is no
 * scalar. Each field is read once.
 */
function scalarFieldsText(record: Fields): number | null {
  let text = 0;
  for (const name of Object.getOwnPropertyNames(record)) {
    const length = scalarText(record[name]);
    if (length === null) return null;
    text += name.length + length;
  }
  return text;
}

/** The most fields an external authority has and is still surely short. */
const SHORT_AUTHORITY_FIELDS = 12;

/**
 * How much text an external authority holds, or null if it is not surely
 * short: it has a field that is no scalar, a symbol for a key, or more
 * fields than a state's notes have room for.
 */
function authorityText(authority: unknown): number | null {
  if (!isObject(authority)) return scalarText(authority);
  return Object.getOwnPropertyNames(authority).length <=
    SHORT_AUTHORITY_FIELDS &&
    Object.getOwnPropertySymbols(authority).length === 0
    ? scalarFieldsText(authority)
    : null;
}

/**
 * Whether an unsigned state is one the core hashes when it crosses alone. A
 * state has a bound of its own there (`PRINCIPAL_STATE_BOUND`), below the
 * bound of a request, so a longer state inside a chain must be refused as it
 * is alone. A state of scalar fields that hold little text is under it; any
 * other is measured as it crosses alone.
 */
function stateCrossesAlone(unsigned: Fields): boolean {
  const { externalAuthority, ...fields } = unsigned;
  const text = scalarFieldsText(fields);
  const authority = authorityText(externalAuthority);
  if (
    text !== null &&
    authority !== null &&
    text + authority <= SHORT_STATE_TEXT
  ) {
    return true;
  }
  try {
    encodeArtifactJson(unsigned, PRINCIPAL_STATE_BOUND);
    return true;
  } catch {
    return false;
  }
}

/**
 * A state as it crosses, or null if it must not cross: it is longer than a
 * state may be. A value that is no object crosses as it is.
 */
function crossState(
  state: PrincipalPolicySignedState,
): { readonly crossed: unknown } | null {
  if (!isObject(state)) return { crossed: state };
  // The fields are read once: what is measured is what crosses.
  const unsigned = pickFields(state, UNSIGNED_STATE_FIELDS);
  if (!stateCrossesAlone(unsigned)) return null;
  const { externalAuthority } = unsigned;
  return {
    crossed: {
      ...unsigned,
      externalAuthority: pick(externalAuthority, HEAD_FIELDS),
      stateHash: state.stateHash,
      // Text that is no signature crosses as none: both are refused alike.
      signature: crossedSignature(state.signature),
    },
  };
}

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
) {
  const crossedState = crossState(state);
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

/** A chain entry as it crosses, or null if it must not cross. */
function crossEntry(
  entry: PrincipalPolicyStateChainEntry,
): CrossedPolicyEntry | null {
  if (!isObject(entry)) {
    return { crossed: entry, state: undefined, projection: [], grants: [] };
  }
  return crossParts(entry.state, entry.projection, entry.grants)?.entry ?? null;
}

/** A chain entry and its artifact, or null if it does not fit a request. */
export function crossPolicyChainEntry(
  entry: PrincipalPolicyStateChainEntry,
): (CrossedPolicyEntry & { readonly artifact: ArtifactJson }) | null {
  const crossed = crossEntry(entry);
  const artifact = crossed && artifactIfItFits(crossed.crossed);
  return crossed && artifact ? { ...crossed, artifact } : null;
}

function pickAuthority(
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

function pickMemberEnvelopes(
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
function bytesOf(key: unknown): Uint8Array {
  if (key instanceof Uint8Array) return key;
  return ArrayBuffer.isView(key) &&
    Object.prototype.toString.call(key) === "[object Uint8Array]"
    ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
    : new Uint8Array();
}

function crossSigners(
  signerPublicKeys: readonly PrincipalPolicySignerPublicKey[],
): {
  readonly signers: unknown;
  readonly publicKeys: Uint8Array[];
} {
  if (!isList(signerPublicKeys)) {
    return { signers: signerPublicKeys, publicKeys: [] };
  }
  return {
    signers: signerPublicKeys.map((signer) =>
      pick(signer, ["userId", "signingKeyFingerprint"]),
    ),
    // A key that is no bytes crosses as no key, which the core refuses.
    publicKeys: signerPublicKeys.map((signer) =>
      bytesOf(isObject(signer) ? signer.signingPublicKey : undefined),
    ),
  };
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

/** How long what crosses beside the artifact is, in bytes. */
function besideLength(
  payloadCiphertext: Uint8Array | undefined,
  publicKeys: readonly Uint8Array[],
): number {
  return publicKeys.reduce(
    (bytes, key) => bytes + key.byteLength,
    payloadCiphertext?.byteLength ?? 0,
  );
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
  const payloadCiphertext =
    typeof artifacts?.ciphertext === "string"
      ? TEXT_ENCODER.encode(artifacts.ciphertext)
      : undefined;
  const policy = artifactIfItFits({
    previousStates: before.previous,
    currentState: current.state,
    currentProjection: current.projection,
    currentGrants: current.grants,
    signers,
    externalAuthority: pickAuthority(chain.externalAuthority),
    expectedReference: pick(chain.expectedReference, HEAD_FIELDS),
    localCheckpoint: pick(chain.localCheckpoint, CHECKPOINT_FIELDS),
    currentMemberEnvelopes: pickMemberEnvelopes(artifacts?.memberEnvelopes),
  });
  const fits =
    policy !== null &&
    policy.json.length + besideLength(payloadCiphertext, publicKeys) <=
      MAX_KEYING_ARTIFACT_JSON_LENGTH;
  if (!fits) return null;
  return {
    policy,
    signerPublicKeys: publicKeys,
    currentArtifacts: artifacts !== undefined,
    payloadCiphertext,
    entries: [...before.entries, current.entry],
  };
}
