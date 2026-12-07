import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  fieldProbeCases,
  TIMESTAMPS,
} from "../keying/core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../keying/core/keyingVectors.testFixtures";
import { toFingerprint } from "../primitives/fingerprint";
import {
  computePrincipalStateHash,
  serializeUnsignedPrincipalState,
  type UnsignedPrincipalState,
} from "./principalState";
import type { SignedPrincipalState } from "./principalStateTypes";
import {
  acceptedAuthority,
  acceptedState,
  ENCAPSULATION_KEY_FINGERPRINT,
  ENCAPSULATION_PUBLIC_KEY_BASE64,
  shortKeyState,
  signatureOf,
  withSignaturesSaidTo,
} from "./principalStateVectors.testFixtures";
import { verifySignedPrincipalStateResult } from "./principalStateVerification";

const FRAME = "principalStateFrame";
const HASH = "computePrincipalStateHash";
const VERIFY = "verifySignedPrincipalState";
const VERIFY_REFUSED = "verifySignedPrincipalState.signatureRefused";

const SIGNATURE_BYTES = 4627;
const PUBLIC_KEY_BYTES = 2592;

/** A key of `bytes` bytes and the fingerprint it has. */
async function keyOf(bytes: number) {
  const key = new Uint8Array(bytes).fill(7);
  return {
    encapsulationPublicKey: bytesToBase64(key),
    keyFingerprint: await toFingerprint(key),
  };
}

/** States the checks accept, and one refusal for each check of the key. */
async function states(): Promise<readonly (readonly [string, unknown])[]> {
  const key = ENCAPSULATION_PUBLIC_KEY_BASE64;
  return [
    ["a group's state", acceptedState],
    [
      "an organization's state",
      { ...acceptedState, principalType: "organization" },
    ],
    [
      "a state of another principal type",
      { ...acceptedState, principalType: "user" },
    ],
    ["a first state", { ...acceptedState, version: 1, prevStateHash: null }],
    [
      "a state with its keys in another order",
      Object.fromEntries(Object.entries(acceptedState).reverse()),
    ],
    [
      "a state with other fields",
      { ...acceptedState, signature: "c2ln", stateHash: "ab".repeat(32) },
    ],
    [
      "a state at the largest version and epoch",
      {
        ...acceptedState,
        version: Number.MAX_SAFE_INTEGER,
        keyEpoch: Number.MAX_SAFE_INTEGER,
      },
    ],
    [
      "a state with no members or grants",
      { ...acceptedState, memberCount: 0, grantCount: 0 },
    ],
    [
      "a state with counts past the safe integers",
      { ...acceptedState, memberCount: 1e21, grantCount: 2 ** 53 },
    ],
    [
      "a state with ids of other scripts",
      {
        ...acceptedState,
        principalId: "é\u{1f600}",
        signerUserId: 'quote " backslash \\ slash /',
        signerDeviceId: "line separator  del\u007f",
        membershipRoot: "control \u0000\u0001\b\t\n\f\r\u001f",
      },
    ],
    [
      "a state with an external authority",
      { ...acceptedState, externalAuthority: acceptedAuthority },
    ],
    [
      "a state whose authority has other fields",
      {
        ...acceptedState,
        externalAuthority: { ...acceptedAuthority, memberCount: 4 },
      },
    ],
    [
      "a state whose authority is an organization",
      {
        ...acceptedState,
        externalAuthority: {
          ...acceptedAuthority,
          principalType: "organization",
        },
      },
    ],
    [
      "a state whose authority is at the largest version",
      {
        ...acceptedState,
        externalAuthority: {
          ...acceptedAuthority,
          version: Number.MAX_SAFE_INTEGER,
          keyEpoch: Number.MAX_SAFE_INTEGER,
        },
      },
    ],
    [
      "a state whose key has a newline",
      { ...acceptedState, encapsulationPublicKey: `${key}\n` },
    ],
    [
      "a state whose key has spare bits set",
      { ...acceptedState, encapsulationPublicKey: `${key.slice(0, -3)}Bx=` },
    ],
    [
      "a state whose key is not padded",
      { ...acceptedState, encapsulationPublicKey: key.replace(/=+$/u, "") },
    ],
    [
      "a state whose key is in the URL alphabet",
      { ...acceptedState, encapsulationPublicKey: `-_${key.slice(2)}` },
    ],
    [
      "a state whose key is one byte short",
      { ...acceptedState, ...(await keyOf(1567)) },
    ],
    [
      "a state whose key is one byte long",
      { ...acceptedState, ...(await keyOf(1569)) },
    ],
    [
      "a state with another key's fingerprint",
      { ...acceptedState, keyFingerprint: "ab".repeat(32) },
    ],
    [
      "a state whose fingerprint is in upper case",
      {
        ...acceptedState,
        keyFingerprint: ENCAPSULATION_KEY_FINGERPRINT.toUpperCase(),
      },
    ],
    ["an empty state", {}],
  ];
}

/*
 * The core reads a field as the type its TypeScript declares, where the
 * TypeScript read whatever it was handed. The two answer alike except for a
 * value of another type in a field the TypeScript did not check the type of:
 * the TypeScript threw the engine's own `TypeError` for `undefined` and
 * `null`, and carried any other value into what it hashed. Those cases are
 * not vectors. principalStatePort.test.ts pins what the core answers them.
 */

/** The probes that are strings a JSON text can say. */
const WELL_FORMED_STRINGS = new Set([
  "an empty string",
  "a string",
  "a hash",
  "an uppercase hash",
  "a uuid",
  "an uppercase uuid",
  "a version 1 uuid",
]);
const LONE_SURROGATE = "a string with a lone surrogate";

/** Fields the TypeScript read `.length` of, whatever they were. */
const UNCHECKED_STRINGS = new Set([
  "principalType",
  "principalId",
  "encapsulationPublicKey",
  "keyFingerprint",
  "signerUserId",
  "signerUserKeyFingerprint",
  "stateHash",
]);
/** Fields the TypeScript accepted any string in, having checked for one. */
const CHECKED_STRINGS = new Set([
  "signerDeviceId",
  "membershipRoot",
  "memberEnvelopesRoot",
  "projectionRoot",
  "grantRoot",
  "payloadCiphertextHash",
]);
const COUNTS = new Set(["memberCount", "grantCount"]);

const AUTHORITY_PROBES = new Set([
  "absent",
  "null",
  "zero",
  "negative zero",
  "one",
  "a fraction",
  "a huge integer",
  "an empty string",
  "a string",
  "an object",
]);

/** Whether the core answers `probe` in `field` as the TypeScript did. */
function answeredAlike(field: string, probe: string): boolean {
  if (UNCHECKED_STRINGS.has(field)) {
    return WELL_FORMED_STRINGS.has(probe);
  }
  if (field === "prevStateHash") {
    return (
      WELL_FORMED_STRINGS.has(probe) ||
      ["absent", "undefined", "null"].includes(probe)
    );
  }
  if (CHECKED_STRINGS.has(field)) {
    return probe !== LONE_SURROGATE;
  }
  return !(COUNTS.has(field) && probe === "negative zero");
}

/** The cases of `fieldProbeCases` the core answers as the TypeScript did. */
function probeCases(
  argument: string,
  valid: Record<string, unknown>,
  authority: boolean,
): KeyingVectorCase[] {
  return fieldProbeCases(FRAME, argument, valid).filter(({ name }) => {
    const [field = "", ...probe] = name
      .slice(`${FRAME} with `.length)
      .split(" ");
    const named = probe.join(" ");
    // An authority's principal type is compared and never carried. Its
    // vectors hold a whole key each, so fewer probes are recorded of it.
    return authority
      ? AUTHORITY_PROBES.has(named) &&
          (field === "principalType" || answeredAlike(field, named))
      : answeredAlike(field, named);
  });
}

/** The states whose hash is recorded as well as their frame. */
const HASHED = new Set([
  "a group's state",
  "a first state",
  "a state with an external authority",
  "a state with another key's fingerprint",
  "an empty state",
]);

/** The verifications recorded with their signature said not to verify too. */
const REACH_A_SIGNATURE = new Set([
  "a signed state",
  "a signed state with an authority",
  "a signed state and a short public key",
  "a refused state with a signature",
]);

async function cases(): Promise<KeyingVectorCase[]> {
  const named = await states();
  const signed = (state: unknown, signature: unknown) => ({
    ...(state as object),
    signature,
  });
  const verifications: readonly (readonly [string, unknown, number])[] = [
    [
      "a signed state",
      signed(acceptedState, signatureOf(SIGNATURE_BYTES)),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a signed state with an authority",
      signed(
        { ...acceptedState, externalAuthority: acceptedAuthority },
        signatureOf(SIGNATURE_BYTES),
      ),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a signed state and a short public key",
      signed(acceptedState, signatureOf(SIGNATURE_BYTES)),
      PUBLIC_KEY_BYTES - 1,
    ],
    [
      "a signed state and a long public key",
      signed(acceptedState, signatureOf(SIGNATURE_BYTES)),
      PUBLIC_KEY_BYTES + 1,
    ],
    [
      "a state with a short signature",
      signed(acceptedState, signatureOf(SIGNATURE_BYTES - 1)),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state with a long signature",
      signed(acceptedState, signatureOf(SIGNATURE_BYTES + 1)),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state whose signature has a newline",
      signed(acceptedState, `${signatureOf(SIGNATURE_BYTES)}\n`),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state whose signature is not padded",
      signed(acceptedState, signatureOf(SIGNATURE_BYTES).replace(/=+$/u, "")),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state with an empty signature",
      signed(acceptedState, ""),
      PUBLIC_KEY_BYTES,
    ],
    ["a state with no signature", acceptedState, PUBLIC_KEY_BYTES],
    [
      "a state whose signature is null",
      signed(acceptedState, null),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state whose signature is a number",
      signed(acceptedState, 7),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a refused state with a signature",
      signed({ ...acceptedState, version: 0 }, signatureOf(SIGNATURE_BYTES)),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a refused state with no signature",
      { ...acceptedState, membershipRoot: "" },
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state with a refused key and a signature",
      signed(shortKeyState, signatureOf(SIGNATURE_BYTES)),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state with another key's fingerprint and a signature",
      signed(
        { ...acceptedState, keyFingerprint: "ab".repeat(32) },
        signatureOf(SIGNATURE_BYTES),
      ),
      PUBLIC_KEY_BYTES,
    ],
    [
      "a state with a refused authority and no signature",
      {
        ...acceptedState,
        externalAuthority: { ...acceptedAuthority, version: 0 },
      },
      PUBLIC_KEY_BYTES,
    ],
  ];
  return [
    ...named.map(([name, state]) => ({
      name: `${FRAME} of ${name}`,
      op: FRAME,
      args: { state },
    })),
    ...named
      .filter(([name]) => HASHED.has(name))
      .map(([name, state]) => ({
        name: `${HASH} of ${name}`,
        op: HASH,
        args: { state },
      })),
    ...probeCases("state", shortKeyState, false),
    ...TIMESTAMPS.map((signedAt) => ({
      name: `${FRAME} signed at ${JSON.stringify(signedAt)}`,
      op: FRAME,
      args: { state: { ...shortKeyState, signedAt } },
    })),
    ...probeCases("authority", acceptedAuthority, true).map(
      ({ name, op, args: { authority } }) => ({
        name: name.replace(" with ", " with an authority's "),
        op,
        args: {
          state: { ...acceptedState, externalAuthority: authority },
        },
      }),
    ),
    ...[VERIFY, VERIFY_REFUSED].flatMap((op) =>
      verifications
        .filter(([name]) => op === VERIFY || REACH_A_SIGNATURE.has(name))
        .map(([name, state, publicKeyBytes]) => ({
          name: `${op} of ${name}`,
          op,
          args: { state, publicKeyBytes },
        })),
    ),
  ];
}

interface VerifyArgs {
  readonly state: SignedPrincipalState;
  readonly publicKeyBytes: number;
}

/** The verifier's answer and what it asked about, or what it refused with. */
async function verifyWith(signaturesVerify: boolean, args: VerifyArgs) {
  const { value: result, asked } = await withSignaturesSaidTo(
    signaturesVerify,
    () =>
      verifySignedPrincipalStateResult(
        args.state,
        new Uint8Array(args.publicKeyBytes).fill(9),
      ),
  );
  if (!result.ok) {
    throw result.error;
  }
  return { state: result.value, asked };
}

test("the accepted state's key has the fingerprint its vectors name", async () => {
  expect((await keyOf(1568)).keyFingerprint).toBe(
    ENCAPSULATION_KEY_FINGERPRINT,
  );
});

test("principal states answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/state.jsonl",
    [
      "serializeUnsignedPrincipalState (principalStateFrame),",
      "computePrincipalStateHash, and verifySignedPrincipalStateResult with",
      "every signature said to verify and with every one said not to.",
      "Recorded from packages/crypto/src/principalState at 30a318fc7, before",
      "the core replaced it, under Bun 1.4.3.",
    ],
    await cases(),
    {
      [FRAME]: (args: { state: UnsignedPrincipalState }) =>
        serializeUnsignedPrincipalState(args.state),
      [HASH]: (args: { state: UnsignedPrincipalState }) =>
        computePrincipalStateHash(args.state),
      [VERIFY]: (args: VerifyArgs) => verifyWith(true, args),
      [VERIFY_REFUSED]: (args: VerifyArgs) => verifyWith(false, args),
    },
  );
});
