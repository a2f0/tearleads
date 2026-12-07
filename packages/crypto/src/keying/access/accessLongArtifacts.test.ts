import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { sign } from "../../signing/sign";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { computeKeyingDomainHash } from "../core/canonical";
import type { KeyingCanonicalPayload } from "../core/canonicalJsonTypes";
import { containerKeyingClient } from "../core/containerKeyingClient";
import { compareCanonicalStrings } from "../core/shared";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type { ReferencedPrincipalHead } from "../principalPolicy/principalPolicyTypes";
import { verifySignedAccessEvent } from "./accessEvent";
import {
  createSignedContainerEvent,
  createVerifiedEvent,
} from "./accessEvent.testFixtures";
import type { VerifiedAccessEvent } from "./accessEventTypes";
import {
  computeAccessManifestHash,
  verifyAccessManifest,
} from "./accessManifest";
import { verifyAccessManifestSnapshot } from "./accessManifestSnapshot";
import type { AccessManifest } from "./accessManifestTypes";
import {
  normalizeReferencedPrincipalHeads,
  referencedPrincipalKey,
} from "./referencedPrincipalHead";

/*
 * `@tearleads/core` never gives back memory a request grew it to, so nothing
 * crosses into it that is longer than a keying request carries. These are
 * the artifacts and paths that can be: they cross in parts, and are held to
 * what they are held to whole.
 */

afterEach(() => {
  mock.restore();
});

const hash = (byte: string) => byte.repeat(32);
const id = (index: number) =>
  `${index.toString(16).padStart(8, "0")}-e89b-42d3-a456-426614174000`;

/** A head, in an order that is not the canonical one. */
function head(index: number): ReferencedPrincipalHead {
  return {
    principalType: index % 2 === 0 ? "organization" : "group",
    principalId: id((index * 7919) % 100_003),
    version: Number.MAX_SAFE_INTEGER,
    keyEpoch: Number.MAX_SAFE_INTEGER,
    stateHash: hash("ab"),
    keyFingerprint: hash("cd"),
  };
}

/** `MAX_CONTAINER_PRINCIPAL_POLICY_REFS` heads: the most a mutation cites. */
const HEADS = Array.from({ length: 4096 }, (_, index) => head(index));

function inCanonicalOrder(
  heads: readonly ReferencedPrincipalHead[],
): ReferencedPrincipalHead[] {
  return [...heads].sort((left, right) =>
    compareCanonicalStrings(
      referencedPrincipalKey(left),
      referencedPrincipalKey(right),
    ),
  );
}

function manifestCiting(
  heads: readonly unknown[],
  event?: VerifiedAccessEvent,
): AccessManifest {
  return {
    version: 1,
    objectKind: "container",
    objectId: "container-1",
    organizationId: "organization-1",
    epoch: 2,
    previousManifestHash: event?.event.previousManifestHash ?? hash("b1"),
    eventHash: event?.eventHash ?? hash("e2"),
    structuralHash: hash("51"),
    grantRoot: hash("61"),
    referencedPrincipalHeads: heads as ReferencedPrincipalHead[],
    referencedUserDeviceHeads: [
      {
        userId: "user-2",
        userDeviceStateHash: hash("ef"),
        userKeyEpoch: 1,
        keyFingerprint: hash("12"),
      },
      {
        userId: "user-1",
        userDeviceStateHash: hash("ef"),
        userKeyEpoch: 1,
        keyFingerprint: hash("12"),
      },
    ],
    keyTargetHash: hash("71"),
  };
}

/** The manifest as its verifier normalizes it, built without the core. */
function normalized(manifest: AccessManifest): AccessManifest {
  return {
    ...manifest,
    referencedPrincipalHeads: inCanonicalOrder(
      manifest.referencedPrincipalHeads,
    ),
    referencedUserDeviceHeads: [
      ...manifest.referencedUserDeviceHeads,
    ].reverse(),
  };
}

/** The longest request handed to the core while `run` runs, in bytes. */
async function longestRequest(run: () => unknown): Promise<number> {
  const dispatch = defaultCoreTransport.dispatch;
  let longest = 0;
  const spy = spyOn(defaultCoreTransport, "dispatch").mockImplementation(
    (request) => {
      longest = Math.max(longest, request.byteLength);
      return dispatch(request);
    },
  );
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return longest;
}

describe("a manifest too long to cross whole", () => {
  const manifest = manifestCiting(HEADS);

  test("is longer than a keying request carries", () => {
    expect(JSON.stringify(manifest).length).toBeGreaterThan(
      2 * MAX_KEYING_ARTIFACT_JSON_LENGTH,
    );
  });

  test("has the hash of its normalized form, and never crosses whole", async () => {
    const payload: KeyingCanonicalPayload<AccessManifest> =
      normalized(manifest);
    const expected = await computeKeyingDomainHash(
      "tearleads.keying.access-manifest",
      payload,
    );
    let manifestHash = "";
    const longest = await longestRequest(async () => {
      manifestHash = await computeAccessManifestHash(manifest);
    });
    expect(manifestHash).toBe(expected);
    // Its parts are artifacts, each within the bound; a little is framing.
    expect(longest).toBeLessThan(MAX_KEYING_ARTIFACT_JSON_LENGTH + 1024);
  });

  test("verifies as a manifest that crosses whole does", async () => {
    const event = await createVerifiedEvent();
    const cited = manifestCiting(HEADS, event);
    const expectedManifestHash = await computeAccessManifestHash(cited);
    const result = await verifyAccessManifest({
      manifest: cited,
      expectedManifestHash,
      event,
      expectedObject: { objectKind: "container", objectId: "container-1" },
      localCheckpoint: {
        objectKind: "container",
        objectId: "container-1",
        organizationId: "organization-1",
        epoch: 2,
        manifestHash: expectedManifestHash,
      },
    });
    if (!result.ok) throw result.error;
    expect(result.value.manifest).toEqual(normalized(cited));
    expect(result.value.manifestHash).toBe(expectedManifestHash);
    expect(result.value.event).toBe(event);

    const snapshot = await verifyAccessManifestSnapshot({
      manifest: cited,
      expectedManifestHash,
    });
    if (!snapshot.ok) throw snapshot.error;
    expect(snapshot.value.manifest).toEqual(normalized(cited));
  });

  test("is refused for what a manifest that crosses whole is refused for", async () => {
    const event = await createVerifiedEvent();
    const cited = manifestCiting(HEADS, event);
    const expectedManifestHash = await computeAccessManifestHash(cited);
    const verify = (
      input: Partial<Parameters<typeof verifyAccessManifest>[0]>,
    ) =>
      verifyAccessManifest({
        manifest: cited,
        expectedManifestHash,
        event,
        ...input,
      });

    expectVerificationError(
      await verify({ expectedManifestHash: hash("00") }),
      "hash_mismatch",
    );
    expectVerificationError(
      await verify({ event: { ...event, eventHash: hash("00") } }),
      "hash_mismatch",
    );
    expectVerificationError(
      await verify({
        expectedObject: { objectKind: "container", objectId: "container-2" },
      }),
      "object_mismatch",
    );
    expectVerificationError(
      await verifyAccessManifestSnapshot({
        manifest: cited,
        expectedManifestHash: hash("00"),
      }),
      "hash_mismatch",
    );
    // A fault in a field, in a head, and across the parts the heads cross in.
    const wrongVersion = await verify({
      manifest: { ...cited, version: 2 as 1 },
    });
    expectVerificationError(wrongVersion, "invalid_domain");
    const badHead = await verify({
      manifest: manifestCiting([...HEADS, { ...head(0), version: 0 }], event),
    });
    expectVerificationError(badHead, "invalid_shape");
    const first = HEADS[0];
    const repeated = await verify({
      manifest: manifestCiting([...HEADS, first], event),
    });
    expectVerificationError(repeated, "duplicate_entry");
    if (!repeated.ok) {
      expect(repeated.error.message).toBe(
        "access manifest referencedPrincipalHeads contains a duplicate",
      );
    }
  });

  test("is refused as too long when its heads cannot cross apart", async () => {
    const result = await verifyAccessManifestSnapshot({
      manifest: {
        ...manifest,
        objectId: "o".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH),
      },
      expectedManifestHash: hash("00"),
    });
    expectVerificationError(result, "invalid_shape");
    if (!result.ok) {
      expect(result.error.message).toBe(
        "access manifest is larger than a keying request carries",
      );
    }
  });
});

describe("a manifest at the edge of what crosses whole", () => {
  test("is refused as what it is, not as a fault", async () => {
    // One too long to cross beside anything, whose heads are no lists.
    const filler = MAX_KEYING_ARTIFACT_JSON_LENGTH - 20;
    for (const manifest of [
      "m".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH - 2),
      { objectId: "o".repeat(filler), referencedPrincipalHeads: 1 },
    ]) {
      const result = await verifyAccessManifestSnapshot({
        manifest: manifest as unknown as AccessManifest,
        expectedManifestHash: hash("00"),
      });
      expectVerificationError(result, "invalid_shape");
    }
  });

  test("keeps a property its copy would lose", async () => {
    const hidden = Object.defineProperty(manifestCiting(HEADS), "extra", {
      value: 1,
      enumerable: false,
    });
    expectVerificationError(
      await verifyAccessManifestSnapshot({
        manifest: hidden,
        expectedManifestHash: hash("00"),
      }),
      "invalid_shape",
    );
  });
});

describe("a list of heads too long to cross whole", () => {
  test("is refused for a head that is not one before a principal cited twice", () => {
    // The repeat is in the first part and the head that is not one in the last.
    const values = [HEADS[0], ...HEADS, { ...head(1), keyEpoch: 0 }];
    expect(() => normalizeReferencedPrincipalHeads(values)).toThrow(
      "referenced principal head.keyEpoch must be a positive integer",
    );
  });

  test("is refused as what it is when it is no list", () => {
    const text = "h".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH);
    expect(() =>
      normalizeReferencedPrincipalHeads(text as unknown as unknown[]),
    ).toThrow("referenced principal heads is larger than a keying request");
    expect(() =>
      normalizeReferencedPrincipalHeads({} as unknown as unknown[]),
    ).toThrow("referenced principal heads must be an array");
  });

  test("is answered in canonical order", () => {
    expect(normalizeReferencedPrincipalHeads(HEADS)).toEqual(
      inCanonicalOrder(HEADS),
    );
  });

  test("is refused for a principal cited twice, wherever the two are", () => {
    const ordered = inCanonicalOrder(HEADS);
    for (const index of [0, 1023, 1024, 2047, 2048, 4095]) {
      const repeated = [...HEADS, { ...ordered[index], version: 1 }];
      expect(() => normalizeReferencedPrincipalHeads(repeated)).toThrow(
        "access manifest referencedPrincipalHeads contains a duplicate",
      );
    }
  });

  test("is refused for the first head that is not one", () => {
    const values = [...HEADS, { ...head(1), keyEpoch: 0 }, "not a head"];
    expect(() => normalizeReferencedPrincipalHeads(values)).toThrow(
      "referenced principal head.keyEpoch must be a positive integer",
    );
  });
});

describe("an event whose body is too long to cross whole", () => {
  const body = {
    action: "grant",
    pad: "p".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH),
  };

  test("verifies on its body's hash", async () => {
    const fixture = await createSignedContainerEvent({ body });
    const input = {
      body: fixture.body,
      event: fixture.event,
      signerPublicKey: fixture.signingPublicKey,
    };
    let result: Awaited<ReturnType<typeof verifySignedAccessEvent>> | undefined;
    const longest = await longestRequest(async () => {
      result = await verifySignedAccessEvent(input);
    });
    if (!result?.ok) throw result?.error;
    expect(result.value.body).toEqual(body);
    expect(longest).toBeLessThan(MAX_KEYING_ARTIFACT_JSON_LENGTH / 2);

    expectVerificationError(
      await verifySignedAccessEvent({
        ...input,
        body: { ...body, action: "revoke" },
      }),
      "hash_mismatch",
    );
  });
});

describe("an answer of the core that is not one", () => {
  test("an event accepted without its signer's signature is a fault", async () => {
    const fixture = await createSignedContainerEvent({});
    const input = {
      body: fixture.body,
      event: fixture.event,
      signerPublicKey: fixture.signingPublicKey,
    };
    const answered = containerKeyingClient.verifyAccessEvent({
      event: { json: JSON.stringify(fixture.event), notes: [] },
      bodySource: {
        case: "body",
        value: { json: JSON.stringify(fixture.body), notes: [] },
      },
      signerPublicKey: fixture.signingPublicKey,
    });
    expect(answered.obligations).toHaveLength(1);
    const [obligation] = answered.obligations;
    if (!obligation) throw new Error("expected an obligation");

    // A signature that verifies, but under a key that is not the signer's.
    const other = generateSigningSeedAndKeyPair();
    const faults = [
      { ...answered, obligations: [] },
      {
        ...answered,
        obligations: [
          {
            ...obligation,
            signature: sign(obligation.message, other.signingPrivateKey),
            publicKey: other.signingPublicKey,
          },
        ],
      },
    ];
    for (const fault of faults) {
      spyOn(containerKeyingClient, "verifyAccessEvent").mockReturnValue(fault);
      const result = await verifySignedAccessEvent(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain(
          "without its signer's signature",
        );
      }
      mock.restore();
    }
    expect((await verifySignedAccessEvent(input)).ok).toBe(true);
  });

  test("a manifest hash of the wrong size is a fault", async () => {
    const manifest = manifestCiting([]);
    const answered = containerKeyingClient.readAccessManifest({
      source: {
        manifest: { json: JSON.stringify(manifest), notes: [] },
        userDeviceHeadsSource: {
          case: "userDeviceHeads",
          value: { json: "[]", notes: [] },
        },
      },
    });
    if (answered.outcome.case !== "value") throw new Error("expected a value");
    spyOn(containerKeyingClient, "readAccessManifest").mockReturnValue({
      ...answered,
      outcome: {
        case: "value",
        value: {
          ...answered.outcome.value,
          manifestHash: answered.outcome.value.manifestHash.subarray(1),
        },
      },
    });
    await expect(computeAccessManifestHash(manifest)).rejects.toThrow(
      "digest of the wrong size",
    );
  });
});
