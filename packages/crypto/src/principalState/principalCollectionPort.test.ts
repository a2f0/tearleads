import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import {
  computePrincipalContainerGrantRoot,
  normalizePrincipalContainerGrants,
} from "./principalContainerGrants";
import {
  computePrincipalMemberEnvelopesRoot,
  normalizePrincipalStateMemberEnvelopes,
  PrincipalMemberEnvelopeValidationError,
} from "./principalMemberEnvelopes";
import {
  computePrincipalMembershipRoot,
  computePrincipalProjectionRoot,
  normalizePrincipalProjectionMembers,
  normalizePrincipalStateMembers,
} from "./principalState";

/*
 * What the core answers about a principal's collections where the TypeScript
 * it replaced had no answer of its own, and how a collection too long for
 * one request crosses.
 *
 * The TypeScript carried whatever a user id or a role held into the root it
 * hashed. The core reads a field as the type it is declared to be. The
 * recorded vectors hold no such case.
 */

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Buffer.from(digest).toString("hex");
}

test("a collection item of another type is refused", async () => {
  const fingerprint = "ab".repeat(32);
  expect(() =>
    normalizePrincipalStateMembers([{ userId: 7 as unknown as string }]),
  ).toThrow("Principal state member userId must be a string");
  expect(() =>
    normalizePrincipalProjectionMembers([
      {
        userId: 7 as unknown as string,
        role: "member",
        identityBundleFingerprint: fingerprint,
      },
    ]),
  ).toThrow("Principal projection member userId must be a string");
  expect(() =>
    normalizePrincipalProjectionMembers([
      {
        userId: "a",
        role: undefined as unknown as "member",
        identityBundleFingerprint: fingerprint,
      },
    ]),
  ).toThrow("Principal projection member role must be a string");
  expect(() =>
    normalizePrincipalContainerGrants([
      { containerId: "a\ud800", accessLevel: "read" },
    ]),
  ).toThrow("Principal container grant is invalid");
  // What is no array has no items to read, as it had none in TypeScript.
  for (const notACollection of [null, 7, {}]) {
    expect(() =>
      normalizePrincipalStateMembers(notACollection as unknown as []),
    ).toThrow(TypeError);
  }
});

const kem = bytesToBase64(new Uint8Array(1568).fill(1));
const wrapped = bytesToBase64(new Uint8Array(3184).fill(1));
const enveloped = (userId: string) => ({
  userId,
  userDeviceStateHash: "1".repeat(64),
  userKeyEpoch: 1,
  memberKeyFingerprint: "2".repeat(64),
  kemCipherText: kem,
  wrappedKey: wrapped,
});

test("every refusal of an envelope is the envelope error", async () => {
  const refused: readonly (readonly [unknown[], string])[] = [
    [[{ ...enveloped("a"), userKeyEpoch: 0 }], "identity is invalid"],
    [[enveloped("a"), enveloped("a")], "duplicate member envelopes"],
    [[{ ...enveloped("a"), kemCipherText: "AAAA" }], "exactly 1568 bytes"],
    [[{ ...enveloped("a"), wrappedKey: "AA" }], "canonical base64 encoding"],
    [[{ ...enveloped("a"), userId: 7 }], "identity is invalid"],
    [
      [{ ...enveloped("a"), userId: "u".repeat(600_000) }],
      "larger than a keying request carries",
    ],
  ];
  for (const [envelopes, message] of refused) {
    const runs: readonly (() => unknown)[] = [
      () => normalizePrincipalStateMemberEnvelopes(envelopes as []),
      () => computePrincipalMemberEnvelopesRoot(envelopes as []),
    ];
    for (const run of runs) {
      const error = await Promise.resolve()
        .then(run)
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(PrincipalMemberEnvelopeValidationError);
      expect(error).toMatchObject({
        code: "invalid_artifact",
        name: "PrincipalMemberEnvelopeValidationError",
      });
      expect(error).toHaveProperty("message", expect.stringContaining(message));
    }
  }
});

/** `count` user ids in an order that is not their canonical one. */
function scrambledIds(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `user-${String((index * 7919) % count).padStart(6, "0")}`,
  );
}

const canonical = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

test("a collection longer than one request has the root of its whole text", async () => {
  const ids = scrambledIds(5000);
  const sorted = [...ids].sort(canonical);

  const members = ids.map((userId) => ({ userId, joined: 1 }));
  const normalizedMembers = sorted.map((userId) => ({ userId }));
  expect(normalizePrincipalStateMembers(members)).toEqual(normalizedMembers);
  expect(await computePrincipalMembershipRoot(members)).toBe(
    await sha256Hex(JSON.stringify(normalizedMembers)),
  );

  const projected = (userId: string) => ({
    userId,
    role: "member" as const,
    identityBundleFingerprint: "ab".repeat(32),
  });
  const normalizedProjection = sorted.map(projected);
  expect(normalizePrincipalProjectionMembers(ids.map(projected))).toEqual(
    normalizedProjection,
  );
  expect(await computePrincipalProjectionRoot(ids.map(projected))).toBe(
    await sha256Hex(JSON.stringify(normalizedProjection)),
  );

  const granted = (containerId: string) => ({
    accessLevel: "read" as const,
    containerId,
  });
  const normalizedGrants = sorted.map(granted);
  expect(normalizePrincipalContainerGrants(ids.map(granted))).toEqual(
    normalizedGrants,
  );
  expect(await computePrincipalContainerGrantRoot(ids.map(granted))).toBe(
    await sha256Hex(JSON.stringify(normalizedGrants)),
  );

  const envelopeIds = scrambledIds(150);
  const normalizedEnvelopes = [...envelopeIds].sort(canonical).map(enveloped);
  expect(
    normalizePrincipalStateMemberEnvelopes(envelopeIds.map(enveloped)),
  ).toEqual(normalizedEnvelopes);
  expect(
    await computePrincipalMemberEnvelopesRoot(envelopeIds.map(enveloped)),
  ).toBe(await sha256Hex(JSON.stringify(normalizedEnvelopes)));
});

test("a collection longer than one request is refused as it is whole", async () => {
  const ids = scrambledIds(5000);
  // The same id twice, in what cross as two different runs or as one.
  for (const repeated of [ids[0], ids[2500], ids[4999]]) {
    const twice = [...ids, repeated ?? ""].map((userId) => ({ userId }));
    expect(normalizePrincipalStateMembers(twice)).toHaveLength(5001);
    await expect(computePrincipalMembershipRoot(twice)).rejects.toThrow(
      "Principal state cannot contain duplicate members",
    );
    const grants = twice.map(({ userId }) => ({
      accessLevel: "read" as const,
      containerId: userId,
    }));
    expect(() => normalizePrincipalContainerGrants(grants)).toThrow(
      "Principal cannot contain duplicate container grants",
    );
  }
  // The first refusal in canonical order wins, whichever run it is in.
  const envelopes = scrambledIds(150).map(enveloped);
  const sortedIds = scrambledIds(150).sort(canonical);
  const at = (index: number) => sortedIds[index] ?? "";
  const refusedAt = (index: number, fields: object) =>
    envelopes.map((envelope) =>
      envelope.userId === at(index) ? { ...envelope, ...fields } : envelope,
    );
  expect(() =>
    normalizePrincipalStateMemberEnvelopes([
      ...refusedAt(140, { userKeyEpoch: 0 }),
      enveloped(at(70)),
    ]),
  ).toThrow("duplicate member envelopes");
  expect(() =>
    normalizePrincipalStateMemberEnvelopes([
      ...refusedAt(10, { kemCipherText: "AAAA" }),
      enveloped(at(70)),
    ]),
  ).toThrow("exactly 1568 bytes");
});

test("a run the core did not order after the one before it is a fault", () => {
  // What a request carries is the core's to check: a run is refused, as a
  // fault and not as an answer, unless it follows the run before it.
  expect(() =>
    principalKeyingClient.normalizePrincipalCollection({
      kind: 1,
      items: { json: '[{"userId":"a"}]', notes: [] },
      afterKey: "b",
    }),
  ).toThrow("must follow the run before it");
});
