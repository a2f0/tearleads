import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHmac, hkdfSync } from "node:crypto";
import {
  issueProjectionPolicyHistoryGrant,
  type ProjectionPolicyHistoryGrant,
  readProjectionPolicyHistoryGrant,
} from "./projectionPolicyHistoryGrant";
import { PrincipalPolicyError } from "./shared";

const GRANT_DOMAIN = "tearleads.projection-policy-history.read-grant.v2";
const CURSOR_KEY_ENV = "DOCUMENT_SYNC_CURSOR_HMAC_KEY";
const CONFIGURED_KEY = "tearleads-test-projection-grant-key-0123456789";

function grant(): ProjectionPolicyHistoryGrant {
  return {
    organizationId: crypto.randomUUID(),
    objectKind: "container",
    objectId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    head: {
      principalType: "group",
      principalId: crypto.randomUUID(),
      version: 65,
      keyEpoch: 1,
      stateHash: "a".repeat(64),
      keyFingerprint: "b".repeat(64),
    },
  };
}

function signedRawPayload(payloadBytes: Buffer, userId: string): string {
  const key = Buffer.from(
    hkdfSync("sha256", CONFIGURED_KEY, Buffer.alloc(0), GRANT_DOMAIN, 32),
  );
  const encodedPayload = payloadBytes.toString("base64url");
  const encodedSignature = createHmac("sha256", key)
    .update(GRANT_DOMAIN)
    .update("\0")
    .update(userId, "utf8")
    .update("\0")
    .update(payloadBytes)
    .digest("base64url");
  return `${encodedPayload}.${encodedSignature}`;
}

function expectRejected(token: string, userId: string): void {
  let caught: unknown;
  try {
    readProjectionPolicyHistoryGrant(token, userId);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PrincipalPolicyError);
  expect(caught).toMatchObject({
    message: "Projection policy history grant is invalid",
    status: 403,
  });
}

function withConfiguredKey(run: () => void): void {
  const previous = process.env[CURSOR_KEY_ENV];
  process.env[CURSOR_KEY_ENV] = CONFIGURED_KEY;
  try {
    run();
  } finally {
    if (previous === undefined) {
      delete process.env[CURSOR_KEY_ENV];
    } else {
      process.env[CURSOR_KEY_ENV] = previous;
    }
  }
}

test("projection history grants bind the user, authorized object, and exact policy head compactly", () => {
  const input = grant();
  const token = issueProjectionPolicyHistoryGrant(input);
  expect(token.length).toBeLessThan(210);
  expect(readProjectionPolicyHistoryGrant(token, input.userId)).toEqual(input);

  const orgSelfGrant: ProjectionPolicyHistoryGrant = {
    organizationId: input.organizationId,
    objectKind: "organization",
    objectId: input.organizationId,
    userId: input.userId,
    head: {
      ...input.head,
      principalType: "organization",
      principalId: input.organizationId,
      version: 200,
    },
  };
  const compactOrgToken = issueProjectionPolicyHistoryGrant(orgSelfGrant);
  expect(compactOrgToken.length).toBeLessThan(165);
  expect(
    readProjectionPolicyHistoryGrant(compactOrgToken, input.userId),
  ).toEqual(orgSelfGrant);

  expectRejected(token, crypto.randomUUID());
  expectRejected(token, "");

  const [payload, signature] = token.split(".");
  if (!payload || !signature) throw new Error("Missing issued token fields");
  for (const mutated of [
    { ...input, objectId: crypto.randomUUID() },
    { ...input, objectKind: "document" as const },
    { ...input, organizationId: crypto.randomUUID() },
    { ...input, head: { ...input.head, version: 66 } },
    { ...input, head: { ...input.head, stateHash: "c".repeat(64) } },
  ]) {
    const [changedPayload] =
      issueProjectionPolicyHistoryGrant(mutated).split(".");
    expectRejected(`${changedPayload}.${signature}`, input.userId);
  }
  for (const malformed of ["", "a.b", `${token}.extra`, "a".repeat(4097)]) {
    expectRejected(malformed, input.userId);
  }
});

test("the public development cursor fallback cannot forge a projection read grant", () => {
  const input = grant();
  const [payload] = issueProjectionPolicyHistoryGrant(input).split(".");
  if (!payload) throw new Error("Missing payload");
  const payloadBytes = Buffer.from(payload, "base64url");
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      "tearleads-development-document-sync-cursor-key",
      Buffer.alloc(0),
      GRANT_DOMAIN,
      32,
    ),
  );
  const forgedSignature = createHmac("sha256", key)
    .update(GRANT_DOMAIN)
    .update("\0")
    .update(input.userId, "utf8")
    .update("\0")
    .update(payloadBytes)
    .digest("base64url");
  expectRejected(`${payload}.${forgedSignature}`, input.userId);
});

test("validly signed but malformed binary grant payloads are rejected", () => {
  withConfiguredKey(() => {
    const input = grant();
    const validToken = issueProjectionPolicyHistoryGrant(input);
    const [validPayload] = validToken.split(".");
    if (!validPayload) throw new Error("Missing payload");
    const validBytes = Buffer.from(validPayload, "base64url");

    expect(readProjectionPolicyHistoryGrant(validToken, input.userId)).toEqual(
      input,
    );

    const wrongVersion = Buffer.from(validBytes);
    wrongVersion[0] = 1;
    expectRejected(signedRawPayload(wrongVersion, input.userId), input.userId);

    const truncated = validBytes.subarray(0, validBytes.length - 1);
    expectRejected(signedRawPayload(truncated, input.userId), input.userId);

    const trailingByte = Buffer.concat([validBytes, Buffer.from([0])]);
    expectRejected(signedRawPayload(trailingByte, input.userId), input.userId);

    const invalidSameAndUuidFlag = Buffer.from(validBytes);
    invalidSameAndUuidFlag[1] = (invalidSameAndUuidFlag[1] ?? 0) | (1 << 3);
    expectRejected(
      signedRawPayload(invalidSameAndUuidFlag, input.userId),
      input.userId,
    );

    const nonMinimalVarint = Buffer.concat([
      validBytes.subarray(0, 50),
      Buffer.from([0x81, 0x00]),
      validBytes.subarray(51),
    ]);
    expectRejected(
      signedRawPayload(nonMinimalVarint, input.userId),
      input.userId,
    );
  });
});

test("legacy v1 JSON grants remain accepted across rolling deploys", () => {
  withConfiguredKey(() => {
    const input = grant();
    const v1Domain = "tearleads.projection-policy-history.read-grant.v1";
    const payload = Buffer.from(
      JSON.stringify({
        version: 1,
        organizationId: input.organizationId,
        objectKind: input.objectKind,
        objectId: input.objectId,
        userId: input.userId,
        head: input.head,
      }),
    ).toString("base64url");
    const key = Buffer.from(
      hkdfSync("sha256", CONFIGURED_KEY, Buffer.alloc(0), v1Domain, 32),
    );
    const sig = createHmac("sha256", key)
      .update(v1Domain)
      .update("\0")
      .update(payload)
      .digest("base64url");
    const v1Token = `${payload}.${sig}`;
    expect(readProjectionPolicyHistoryGrant(v1Token, input.userId)).toEqual(
      input,
    );
    expectRejected(v1Token, crypto.randomUUID());
  });
});

test("multi-object v2 grants round-trip mixed additionalObjectIds and reject malformed or duplicate tails", () => {
  withConfiguredKey(() => {
    const base = grant();
    const siblingUuid = crypto.randomUUID();
    const siblingCustom = "custom-object-id-2";
    const multiGrant: ProjectionPolicyHistoryGrant = {
      ...base,
      additionalObjectIds: [
        base.objectId,
        siblingUuid,
        siblingCustom,
        siblingUuid,
      ],
    };
    const token = issueProjectionPolicyHistoryGrant(multiGrant);
    expect(readProjectionPolicyHistoryGrant(token, base.userId)).toEqual({
      ...base,
      additionalObjectIds: [siblingUuid, siblingCustom],
    });

    // Tampered tail without valid HMAC is rejected.
    const [validMultiPayload, validMultiSig] = token.split(".");
    if (!validMultiPayload || !validMultiSig) throw new Error("missing parts");
    const tamperedBytes = Buffer.from(validMultiPayload, "base64url");
    tamperedBytes[tamperedBytes.length - 1] =
      (tamperedBytes[tamperedBytes.length - 1] ?? 0) ^ 0xff;
    expectRejected(
      `${tamperedBytes.toString("base64url")}.${validMultiSig}`,
      base.userId,
    );

    // Validly signed payloads with count=0, count=32, duplicate id, or primary id in tail.
    const singleToken = issueProjectionPolicyHistoryGrant(base);
    const [singlePayload] = singleToken.split(".");
    if (!singlePayload) throw new Error("missing single payload");
    const singleBytes = Buffer.from(singlePayload, "base64url");

    const zeroCount = Buffer.concat([singleBytes, Buffer.from([0])]);
    expectRejected(signedRawPayload(zeroCount, base.userId), base.userId);

    const overMaxCount = Buffer.concat([
      singleBytes,
      Buffer.from([
        32,
        ...Array.from({ length: 32 }, (_, idx) => [
          0,
          0x00,
          0x02,
          0x61,
          0x30 + (idx % 10),
        ]).flat(),
      ]),
    ]);
    expectRejected(signedRawPayload(overMaxCount, base.userId), base.userId);

    const primaryUuidBytes = Buffer.from(
      base.objectId.replaceAll("-", ""),
      "hex",
    );
    const primaryRepeatedInTail = Buffer.concat([
      singleBytes,
      Buffer.from([1, 1]),
      primaryUuidBytes,
    ]);
    expectRejected(
      signedRawPayload(primaryRepeatedInTail, base.userId),
      base.userId,
    );

    const siblingUuidBytes = Buffer.from(
      siblingUuid.replaceAll("-", ""),
      "hex",
    );
    const duplicateSiblingInTail = Buffer.concat([
      singleBytes,
      Buffer.from([2, 1]),
      siblingUuidBytes,
      Buffer.from([1]),
      siblingUuidBytes,
    ]);
    expectRejected(
      signedRawPayload(duplicateSiblingInTail, base.userId),
      base.userId,
    );
  });
});
