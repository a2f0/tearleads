import { expect, spyOn, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import type { OrganizationReplacementAuthorization } from "@tearleads/validators/util";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import { KeyingVerificationError } from "../keying/core/verificationError";
import { generateSigningSeedAndKeyPair } from "../signing/generateKeyPair";
import { sign } from "../signing/sign";
import {
  isValidOrganizationLeaveRequest,
  organizationLeaveRequestSigningBytes,
  signOrganizationLeaveRequest,
} from "./organizationLeaveRequest";
import {
  organizationReplacementSigningBytes,
  verifyOrganizationReplacementAuthorization,
} from "./organizationReplacement";

/*
 * What the core answers where the TypeScript it replaced threw the engine's
 * `TypeError`, and that nothing the core says about a replacement
 * authorization is taken for a verified signature.
 */

const keys = generateSigningSeedAndKeyPair();
const payload = {
  replacesOrganizationId: crypto.randomUUID(),
  organizationId: crypto.randomUUID(),
  rootContainerId: crypto.randomUUID(),
  userId: crypto.randomUUID(),
  organizationStateHash: "a".repeat(64),
  adminGroupId: crypto.randomUUID(),
  adminGroupStateHash: "b".repeat(64),
  memberGroupId: crypto.randomUUID(),
  memberGroupStateHash: "c".repeat(64),
  rootManifestHash: "d".repeat(64),
  rootMetadataDocumentId: crypto.randomUUID(),
  signerDeviceId: "root",
  signerKeyFingerprint: "f".repeat(64),
};

function authorize(
  signed: typeof payload,
  signingKeys = keys,
): OrganizationReplacementAuthorization {
  return {
    ...signed,
    signature: bytesToBase64(
      sign(
        organizationReplacementSigningBytes(signed),
        signingKeys.signingPrivateKey,
      ),
    ),
  };
}

function refusalOf(run: () => unknown): [string, string] | null {
  try {
    run();
  } catch (error) {
    return error instanceof KeyingVerificationError
      ? [error.code, error.message]
      : null;
  }
  return null;
}

test("a payload that is no object is refused in the serializer's words", () => {
  for (const value of [null, undefined, 7, "payload"]) {
    expect(
      refusalOf(() => organizationReplacementSigningBytes(value as never)),
    ).toEqual(["invalid_shape", "payload.replacesOrganizationId is undefined"]);
    expect(
      refusalOf(() => organizationLeaveRequestSigningBytes(value as never)),
    ).toEqual(["invalid_shape", "payload.membersHead.keyEpoch is undefined"]);
  }
  expect(
    refusalOf(() =>
      organizationLeaveRequestSigningBytes({ membersHead: null } as never),
    ),
  ).toEqual(["invalid_shape", "payload.membersHead.keyEpoch is undefined"]);
});

test("a leave request is signed and verified over the core's frame", () => {
  const request = signOrganizationLeaveRequest(
    {
      organizationId: crypto.randomUUID(),
      userId: crypto.randomUUID(),
      requestedAt: "2026-04-07T12:00:00.000Z",
      signerDeviceId: "root",
      signerKeyFingerprint: "f".repeat(64),
      membersHead: {
        principalId: crypto.randomUUID(),
        version: 7,
        keyEpoch: 2,
        stateHash: "c".repeat(64),
        keyFingerprint: "e".repeat(64),
      },
    },
    keys,
  );
  expect(isValidOrganizationLeaveRequest(request, keys.signingPublicKey)).toBe(
    true,
  );
  expect(
    isValidOrganizationLeaveRequest(
      { ...request, membersHead: { ...request.membersHead, keyEpoch: 3 } },
      keys.signingPublicKey,
    ),
  ).toBe(false);
  expect(
    isValidOrganizationLeaveRequest(
      request,
      generateSigningSeedAndKeyPair().signingPublicKey,
    ),
  ).toBe(false);
});

test("a request too long to cross is refused as its verifier refuses", () => {
  const head = {
    principalId: crypto.randomUUID(),
    version: 7,
    keyEpoch: 2,
    stateHash: "c".repeat(64),
    keyFingerprint: "e".repeat(64),
  };
  const request = {
    organizationId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    requestedAt: "2026-04-07T12:00:00.000Z",
    signerDeviceId: "root",
    signerKeyFingerprint: "f".repeat(64),
    membersHead: head,
  };
  // The schema gives a head's hashes no length. Just under the bound a
  // request still verifies; over it, it is not valid, and nothing throws.
  const long = (length: number) => ({
    ...request,
    membersHead: { ...head, stateHash: "c".repeat(length) },
  });
  const under = signOrganizationLeaveRequest(long(60_000), keys);
  expect(isValidOrganizationLeaveRequest(under, keys.signingPublicKey)).toBe(
    true,
  );
  const signed = signOrganizationLeaveRequest(request, keys);
  expect(
    isValidOrganizationLeaveRequest(
      { ...signed, ...long(70_000) },
      keys.signingPublicKey,
    ),
  ).toBe(false);
  expect(
    refusalOf(() => organizationLeaveRequestSigningBytes(long(70_000))),
  ).toEqual([
    "invalid_shape",
    "organization request is larger than a keying request carries",
  ]);
  // A replacement's only field without a length is its signature.
  expect(
    refusalOf(() =>
      verifyOrganizationReplacementAuthorization(
        { ...payload, signature: "A".repeat(70_000) },
        keys.signingPublicKey,
      ),
    ),
  ).toEqual([
    "signature_mismatch",
    "Organization replacement signature is invalid",
  ]);
});

test("a refused signature wins over what is refused behind it", () => {
  const own = { ...payload, organizationId: payload.replacesOrganizationId };
  // Signed by its holder: the signature holds, so what follows it answers.
  expect(
    refusalOf(() =>
      verifyOrganizationReplacementAuthorization(
        authorize(own),
        keys.signingPublicKey,
      ),
    ),
  ).toEqual([
    "object_mismatch",
    "Organization replacement does not name a fresh destination",
  ]);
  // Signed by another: the verifier stops at the signature.
  expect(
    refusalOf(() =>
      verifyOrganizationReplacementAuthorization(
        authorize(own, generateSigningSeedAndKeyPair()),
        keys.signingPublicKey,
      ),
    ),
  ).toEqual([
    "signature_mismatch",
    "Organization replacement signature is invalid",
  ]);
  expect(
    refusalOf(() =>
      verifyOrganizationReplacementAuthorization(
        { ...authorize(payload), extra: true },
        keys.signingPublicKey,
      ),
    ),
  ).toEqual([
    "object_mismatch",
    "Organization replacement authorization is missing or malformed",
  ]);
});

test("an acceptance that names no signature is a fault, never an answer", () => {
  const authorization = authorize(payload, generateSigningSeedAndKeyPair());
  const real = principalKeyingClient.verifyOrganizationReplacement.bind(
    principalKeyingClient,
  );
  const core = spyOn(
    principalKeyingClient,
    "verifyOrganizationReplacement",
  ).mockImplementation((request) => ({ ...real(request), obligations: [] }));
  try {
    expect(() =>
      verifyOrganizationReplacementAuthorization(
        authorization,
        keys.signingPublicKey,
      ),
    ).toThrow("accepted an organization replacement without its signature");
  } finally {
    core.mockRestore();
  }
  // With the answer as the core gave it, the forged signature is refused.
  expect(
    refusalOf(() =>
      verifyOrganizationReplacementAuthorization(
        authorization,
        keys.signingPublicKey,
      ),
    ),
  ).toEqual([
    "signature_mismatch",
    "Organization replacement signature is invalid",
  ]);
});
