import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { PRINCIPAL_STATE_BOUND } from "../../principalState/principalState";
import { crossedSignature } from "../../principalState/principalStateVerification";
import { encodeArtifactJson } from "../core/artifactJson";
import type { PrincipalPolicySignedState } from "./principalPolicyTypes";

/*
 * How one signed principal state crosses into `@tearleads/core` inside a
 * policy chain: as it crosses alone, and only if it may cross alone.
 */

export type Fields = Record<string, unknown>;

/**
 * Whether a value has properties to read. The TypeScript verifier read the
 * properties of whatever object it was handed, plain or not, so any object
 * crosses as the fields the core reads of it.
 */
export function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null;
}

/** The named fields of a record. */
export function pickFields(record: Fields, fields: readonly string[]): Fields {
  const picked: Fields = {};
  for (const field of fields) {
    picked[field] = record[field];
  }
  return picked;
}

/** The named fields of an object, or a value that is not one as it is. */
export function pick(value: unknown, fields: readonly string[]): unknown {
  return isObject(value) ? pickFields(value, fields) : value;
}

/** The fields of an unsigned state: what `toUnsignedPrincipalState` keeps. */
export const UNSIGNED_STATE_FIELDS = [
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

/**
 * A plain object's own properties, each read once and as visible as it was:
 * a property JSON leaves out still counts toward what an artifact carries.
 */
export function readOnce(record: Fields): Fields {
  const copy: Fields = {};
  for (const key of Reflect.ownKeys(record)) {
    Object.defineProperty(copy, key, {
      value: Reflect.get(record, key),
      enumerable: Object.prototype.propertyIsEnumerable.call(record, key),
    });
  }
  return copy;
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
  if (!isPlainObject(authority)) return null;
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
  // A field that holds an object, or an authority that is not surely short,
  // would be read again to be measured. Such a state does not cross here:
  // its chain is verified as one too long for a request is, which refuses
  // or accepts the state as it does alone.
  const holdsObjects =
    text === null ||
    (authority === null &&
      (isPlainObject(externalAuthority) || Array.isArray(externalAuthority)));
  if (holdsObjects) {
    return false;
  }
  if (authority !== null && text + authority <= SHORT_STATE_TEXT) {
    return true;
  }
  // Scalars only, or an authority that is no plain object and crosses as a
  // value JSON has no form for: nothing here is read twice.
  try {
    encodeArtifactJson(unsigned, PRINCIPAL_STATE_BOUND);
    return true;
  } catch {
    return false;
  }
}

/**
 * How a state's signature crosses: what crosses in its place, or null if the
 * state must not cross for it.
 */
export type CrossSignature = (
  signature: unknown,
) => { crossed: unknown } | null;

/**
 * For a verifier that checks the signature: text that is no signature
 * crosses as none, and both are refused alike.
 */
export const asCheckedSignature: CrossSignature = (signature) => ({
  crossed: crossedSignature(signature),
});

/**
 * A state as it crosses, or null if it must not cross: it is longer than a
 * state may be. A value that is no object crosses as it is.
 */
export function crossState(
  state: PrincipalPolicySignedState,
  crossSignature: CrossSignature = asCheckedSignature,
): { readonly crossed: unknown } | null {
  if (!isObject(state)) return { crossed: state };
  // Every field is read once: what is measured is what crosses.
  const fields = pickFields(state, UNSIGNED_STATE_FIELDS);
  const { externalAuthority } = fields;
  // The external authority crosses as it does when a state crosses alone:
  // whole if it is a plain object, and otherwise as the value it is, which
  // the core refuses.
  const unsigned = {
    ...fields,
    externalAuthority: isPlainObject(externalAuthority)
      ? readOnce(externalAuthority)
      : externalAuthority,
  };
  const signature = crossSignature(state.signature);
  if (!signature || !stateCrossesAlone(unsigned)) return null;
  return {
    crossed: {
      ...unsigned,
      stateHash: state.stateHash,
      signature: signature.crossed,
    },
  };
}
