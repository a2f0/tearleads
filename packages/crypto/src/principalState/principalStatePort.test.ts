import { expect, spyOn, test } from "bun:test";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import { KeyingVerificationError } from "../keying/core/verificationError";
import { pqcClient } from "../primitives/pqcClient";
import { generateSigningSeedAndKeyPair } from "../signing/generateKeyPair";
import { verifyHistorySignature } from "../signing/verifiedHistorySignature";
import { PrincipalPolicyValidationError } from "./principalPolicyValidationError";
import {
  computePrincipalStateHash,
  encodeUnsignedPrincipalState,
  normalizeUnsignedPrincipalState,
  serializeUnsignedPrincipalState,
  signPrincipalState,
} from "./principalState";
import type {
  SignedPrincipalState,
  UnsignedPrincipalState,
} from "./principalStateTypes";
import { acceptedState } from "./principalStateVectors.testFixtures";
import { verifySignedPrincipalStateResult } from "./principalStateVerification";

/*
 * What the core answers about a principal state where the TypeScript it
 * replaced had no answer of its own, and that nothing the core says is taken
 * for a verified signature.
 *
 * The TypeScript read `.length` of whatever a field held and carried any
 * value into what it hashed: a field of another type threw the engine's
 * `TypeError` or was accepted. The core reads a field as the type it is
 * declared to be. The recorded vectors hold neither kind of case.
 */

const state = acceptedState as UnsignedPrincipalState;
const having = (fields: Record<string, unknown>) =>
  ({ ...state, ...fields }) as UnsignedPrincipalState;
const without = (field: keyof UnsignedPrincipalState) => {
  const { [field]: _, ...rest } = state;
  return rest as UnsignedPrincipalState;
};

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Buffer.from(digest).toString("hex");
}

test("a state field of another type is refused as its missing value is", async () => {
  const refusals: readonly (readonly [UnsignedPrincipalState, string])[] = [
    [having({ principalId: 7 }), "Principal state principalId cannot be empty"],
    [without("principalId"), "Principal state principalId cannot be empty"],
    [
      having({ keyFingerprint: null }),
      "Principal state keyFingerprint cannot be empty",
    ],
    [
      having({ signerUserId: ["user-1"] }),
      "Principal state signerUserId cannot be empty",
    ],
    [
      having({ principalType: 1 }),
      "Principal state principalType must be a string",
    ],
    [
      having({ prevStateHash: 0 }),
      "Principal state prevStateHash must be a string or null",
    ],
    [
      having({ principalId: "a\ud800" }),
      "Principal state principalId must be a well-formed string",
    ],
    [
      having({ memberCount: -0 }),
      "Principal state memberCount must be a non-negative integer",
    ],
    [
      without("externalAuthority"),
      "Principal state externalAuthority is invalid",
    ],
    [
      having({ externalAuthority: { principalType: "group", principalId: 7 } }),
      "Principal state externalAuthority is invalid",
    ],
  ];
  for (const [refused, message] of refusals) {
    const error = await normalizeUnsignedPrincipalState(refused).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(KeyingVerificationError);
    expect(error).not.toBeInstanceOf(PrincipalPolicyValidationError);
    expect(error).toHaveProperty("message", message);
    await expect(computePrincipalStateHash(refused)).rejects.toThrow(message);
    const result = await verifySignedPrincipalStateResult(
      { ...refused, signature: "" },
      new Uint8Array(2592),
    );
    expect(
      result.ok ? null : [result.error.code, result.error.message],
    ).toEqual(["invalid_shape", message]);
  }
});

test("a state without a previous hash is framed without one", async () => {
  expect(await serializeUnsignedPrincipalState(without("prevStateHash"))).toBe(
    (await serializeUnsignedPrincipalState(state)).replace(
      `"prevStateHash":"${state.prevStateHash}",`,
      "",
    ),
  );
});

test("a normalized state is the fields its frame holds", async () => {
  const normalized = await normalizeUnsignedPrincipalState({
    ...having({
      externalAuthority: {
        principalType: "group",
        principalId: "admins",
        version: 3,
        keyEpoch: 2,
        stateHash: "s",
        keyFingerprint: "f",
        memberCount: 9,
      },
    }),
    ...{ signature: "c2ln", stateHash: "ab" },
  });
  expect(normalized).toEqual({
    ...state,
    externalAuthority: {
      principalType: "group",
      principalId: "admins",
      version: 3,
      keyEpoch: 2,
      stateHash: "s",
      keyFingerprint: "f",
    },
  });
  expect(Object.keys(normalized)).toEqual(Object.keys(state));
  expect(
    new TextDecoder().decode(encodeUnsignedPrincipalState(normalized)),
  ).toBe(await serializeUnsignedPrincipalState(normalized));
  expect(await computePrincipalStateHash(normalized)).toBe(
    await sha256Hex(await serializeUnsignedPrincipalState(normalized)),
  );
});

test("a value that is no state is refused and not thrown by its verifier", async () => {
  for (const value of [null, undefined]) {
    const result = await verifySignedPrincipalStateResult(
      value as unknown as SignedPrincipalState,
      new Uint8Array(2592),
    );
    expect(result.ok ? null : result.error.code).toBe("invalid_shape");
  }
});

test("a state too long to be a header is refused before it crosses", async () => {
  const long = having({ principalId: "p".repeat(70_000) });
  const dispatched = spyOn(principalKeyingClient, "normalizePrincipalState");
  try {
    await expect(normalizeUnsignedPrincipalState(long)).rejects.toThrow(
      "principal state is larger than a keying request carries",
    );
    expect(dispatched).not.toHaveBeenCalled();
  } finally {
    dispatched.mockRestore();
  }
  const result = await verifySignedPrincipalStateResult(
    { ...long, signature: "" },
    new Uint8Array(2592),
  );
  expect(result.ok ? null : [result.error.code, result.error.message]).toEqual([
    "invalid_shape",
    "principal state is larger than a keying request carries",
  ]);
});

test("a signature too long to be one is refused as a signature", async () => {
  // A header its signer accepted stays verifiable with its signature beside
  // it, and text longer than a signature is refused as no signature.
  const keys = generateSigningSeedAndKeyPair();
  const signed = await signPrincipalState(state, keys.signingPrivateKey);
  const notSignatures: unknown[] = [
    "A".repeat(70_000),
    `${signed.signature}A`,
    "\u0000".repeat(signed.signature.length),
    "\ud800".repeat(signed.signature.length),
    Array.from({ length: 40_000 }, () => "signature"),
    { signature: signed.signature },
    null,
  ];
  for (const signature of notSignatures) {
    const result = await verifySignedPrincipalStateResult(
      { ...signed, signature: signature as string },
      keys.signingPublicKey,
    );
    expect(result.ok ? null : result.error.code).toBe("signature_mismatch");
  }
  const refused = await verifySignedPrincipalStateResult(
    { ...signed, version: 0, signature: "A".repeat(70_000) },
    keys.signingPublicKey,
  );
  expect(refused.ok ? null : refused.error.code).toBe("invalid_shape");
  // A header too long to read is that, whatever its signature holds.
  for (const signature of ["", "A".repeat(70_000), signed.signature]) {
    const tooLong = await verifySignedPrincipalStateResult(
      { ...having({ principalId: "p".repeat(66_000) }), signature },
      keys.signingPublicKey,
    );
    expect(tooLong.ok ? null : tooLong.error.code).toBe("invalid_shape");
  }
  // The longest header that is framed: a state just under the bound.
  const long = having({ principalId: "p".repeat(62_000) });
  const signedLong = await signPrincipalState(long, keys.signingPrivateKey);
  expect(
    (await verifySignedPrincipalStateResult(signedLong, keys.signingPublicKey))
      .ok,
  ).toBe(true);
});

test("a state verifies only once its signature has", async () => {
  const keys = generateSigningSeedAndKeyPair();
  const signed = await signPrincipalState(state, keys.signingPrivateKey);
  verifyHistorySignature.clear();
  const checked = spyOn(pqcClient, "mlDsa87Verify");
  try {
    const accepted = await verifySignedPrincipalStateResult(
      signed,
      keys.signingPublicKey,
    );
    expect(accepted).toEqual({ ok: true, value: state });
    expect(checked).toHaveBeenCalledTimes(1);
    // Remembered: the same state costs no signature mathematics again.
    expect(
      (await verifySignedPrincipalStateResult(signed, keys.signingPublicKey))
        .ok,
    ).toBe(true);
    expect(checked).toHaveBeenCalledTimes(1);

    const other = generateSigningSeedAndKeyPair().signingPublicKey;
    const refused = await verifySignedPrincipalStateResult(signed, other);
    expect(refused.ok ? null : refused.error.code).toBe("signature_mismatch");
    expect(checked).toHaveBeenCalledTimes(2);
    const tampered = await verifySignedPrincipalStateResult(
      { ...signed, memberCount: 3 },
      keys.signingPublicKey,
    );
    expect(tampered.ok ? null : tampered.error.code).toBe("signature_mismatch");
  } finally {
    checked.mockRestore();
    verifyHistorySignature.clear();
  }
});

test("an acceptance that names no signature is a fault, never an answer", async () => {
  const keys = generateSigningSeedAndKeyPair();
  const signed = await signPrincipalState(state, keys.signingPrivateKey);
  const real = principalKeyingClient.verifySignedPrincipalState.bind(
    principalKeyingClient,
  );
  const core = spyOn(
    principalKeyingClient,
    "verifySignedPrincipalState",
  ).mockImplementation((request) => ({ ...real(request), obligations: [] }));
  try {
    await expect(
      verifySignedPrincipalStateResult(signed, keys.signingPublicKey),
    ).rejects.toThrow("accepted a principal state without its signature");
  } finally {
    core.mockRestore();
  }
});
