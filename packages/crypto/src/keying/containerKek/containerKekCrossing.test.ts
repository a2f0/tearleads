import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import {
  hash,
  KEY_1,
  userHead,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { verifyContainerKekState } from "./containerKek";
import {
  containerKekRecipientEvidence,
  containerKekStateEvidence,
} from "./containerKekEvidence";
import type {
  DeriveContainerKekRecipientTargetsInput,
  VerifyContainerKekStateInput,
} from "./containerKekTypes";
import {
  ALICE,
  ALICE_KEY,
  BOB_WRAP,
  childScene,
  GRANTED,
  GROUP,
  GROUP_POLICY,
  grantedScene,
  ROOT,
  ROOT_KEK,
  ROOT_WRAP,
  rootScene,
  type Scene,
  userKeyOf,
} from "./containerKekVectors.testFixtures";
import { deriveContainerKekRecipientTargets } from "./recipientTargets";

/*
 * How `verifyContainerKekState` crosses into `@tearleads/core`: in one call,
 * with what the vectors cannot hold checked here: what crosses and what is
 * held back, what is read of the caller's values and how often, and what is
 * too long to cross at all.
 */

afterEach(() => {
  mock.restore();
});

const verify = (scene: Scene) =>
  verifyContainerKekState(scene as unknown as VerifyContainerKekStateInput);

/** The text of every request the core is sent while `run` runs. */
async function requestsOf(run: () => Promise<unknown>): Promise<string[]> {
  const requests: string[] = [];
  const { dispatch } = defaultCoreTransport;
  // The transport reuses its request buffer, so a request is read as it is
  // sent and not afterwards.
  spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
    requests.push(Buffer.from(request).toString("latin1"));
    return dispatch.call(defaultCoreTransport, request);
  });
  await run();
  mock.restore();
  return requests;
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

const { keyEpoch: ROOT_KEY_EPOCH } = rootScene as { keyEpoch: Scene };
/** One property of a value a test reads back as it crossed. */
const at = (value: Scene | undefined, key: string): unknown =>
  value === undefined ? undefined : Reflect.get(value, key);

test("a container KEK state is verified in one call, without its ciphertext", async () => {
  const kemCipherText = `kem-${"A".repeat(2088)}`;
  const wrap = { ...ROOT_WRAP, kemCipherText, wrappedKey: "wrapped-key-text" };
  let result: Awaited<ReturnType<typeof verify>> | undefined;
  const requests = await requestsOf(async () => {
    result = await verify({ ...rootScene, wraps: [wrap] });
  });
  expect(requests).toHaveLength(1);
  const [request = ""] = requests;
  // The ciphertext and the wrapped key are held here and do not cross; the
  // 2 KiB public key crosses once, beside the evidence.
  expect(request).not.toContain(kemCipherText);
  expect(request).not.toContain("wrapped-key-text");
  expect(occurrences(request, KEY_1)).toBe(1);
  if (!result?.ok) throw result?.error;
  // What is returned is the wrap as it was handed in, normalized.
  expect(result.value.wraps).toEqual([wrap] as never);
  expect(result.value.wraps[0]).not.toBe(wrap);
  expect(result.value.keyEpoch).toEqual(ROOT_KEY_EPOCH as never);
  expect(result.value.containerId).toBe("container-root");
  expect(result.value.accessManifestHash).toBe(ROOT.manifestHash);
});

test("a wrap's ciphertext is held as it is, whatever its code units are", async () => {
  // The verifier never serializes a wrap, so text that is not well-formed
  // Unicode is accepted and returned as it was.
  const wrap = {
    ...ROOT_WRAP,
    kemCipherText: "kem-\ud800",
    wrappedKey: "\udc00",
  };
  const result = await verify({ ...rootScene, wraps: [wrap] });
  if (!result.ok) throw result.error;
  expect(result.value.wraps).toEqual([wrap] as never);
});

test("wraps are returned in the canonical order of their keys", async () => {
  const result = await verify({
    ...grantedScene,
    wraps: [BOB_WRAP, ROOT_WRAP],
  });
  if (!result.ok) throw result.error;
  expect(result.value.wraps).toEqual([ROOT_WRAP, BOB_WRAP] as never);
  expect(
    result.value.recipientTargets.map((target) => target.recipientId),
  ).toEqual(["alice", "bob"]);
});

test("each property of a key epoch and of a wrap is read once", async () => {
  const reads = { epoch: 0, wrap: 0 };
  const keyEpoch = Object.defineProperty({ ...ROOT_KEY_EPOCH }, "id", {
    enumerable: true,
    get: () => {
      reads.epoch += 1;
      return ROOT_WRAP.containerKeyEpochId;
    },
  });
  const wrap = Object.defineProperty({ ...ROOT_WRAP }, "wrapManifestHash", {
    enumerable: true,
    get: () => {
      reads.wrap += 1;
      // A wrap that answers differently a second time is not asked twice.
      return reads.wrap === 1 ? ROOT.manifestHash : hash("00");
    },
  });
  const result = await verify({ ...rootScene, keyEpoch, wraps: [wrap] });
  if (!result.ok) throw result.error;
  expect(reads).toEqual({ epoch: 1, wrap: 1 });
  expect(result.value.wraps[0]?.wrapManifestHash).toBe(ROOT.manifestHash);
  expect(result.value.containerKeyEpochId).toBe(
    ROOT_WRAP.containerKeyEpochId as string,
  );
});

test("a wrap or a key epoch with a property that is not enumerable is refused", async () => {
  const hidden = (value: Scene, key: string) =>
    Object.defineProperty({ ...value }, key, {
      enumerable: false,
      value: "hidden",
    });
  const wrap = await verify({
    ...rootScene,
    wraps: [hidden(ROOT_WRAP, "extra")],
  });
  expectVerificationError(wrap, "invalid_shape");
  expect(wrap.ok ? "" : wrap.error.message).toContain(
    "container key wrap has unexpected keys",
  );
  // A property the object should have reads as undefined where it is hidden.
  const held = await verify({
    ...rootScene,
    wraps: [hidden(ROOT_WRAP, "wrappedKey")],
  });
  expect(held.ok ? "" : held.error.message).toBe(
    "container key wrap.wrappedKey must be a string",
  );
  const epoch = await verify({
    ...rootScene,
    keyEpoch: hidden(ROOT_KEY_EPOCH, "extra"),
  });
  expect(epoch.ok ? "" : epoch.error.message).toContain(
    "container key epoch has unexpected keys",
  );
});

test("wraps that are no list are refused", async () => {
  for (const wraps of [undefined, null, "wraps", { length: 0 }]) {
    expectVerificationError(
      await verify({ ...rootScene, wraps }),
      "invalid_shape",
    );
  }
});

test("a public key that is not text crosses in the evidence and is refused there", async () => {
  for (const containerKeyPublicKey of [undefined, 7, "\ud800"]) {
    const manifest = {
      ...ROOT,
      state: { ...ROOT.state, containerKeyPublicKey },
    };
    const result = await verify({ ...rootScene, containerManifest: manifest });
    expect(result.ok ? "" : result.error.message).toBe(
      "Container KEK public key must be base64",
    );
  }
});

test("only a manifest a wrap cites crosses with its recipients", () => {
  const evidence = (wraps: unknown) =>
    containerKekStateEvidence(
      grantedScene as unknown as VerifyContainerKekStateInput,
      wraps,
    ) as {
      containerManifest: Scene;
      containerManifestHistory: Scene[];
    };
  const cited = evidence([ROOT_WRAP, BOB_WRAP]);
  expect(at(cited.containerManifest, "recipients")).toBeDefined();
  expect(at(cited.containerManifest, "containerKeyPublicKey")).toBe(KEY_1);
  expect(at(cited.containerManifestHistory[0], "recipients")).toEqual({
    directGrants: [["user", "alice"]],
    principals: [],
    userDeviceHeads: [ALICE],
  });
  // The current manifest always does; one of the history no wrap cites, or
  // that wraps that are no list cannot cite, does not.
  for (const wraps of [[BOB_WRAP], "wraps", [null, "wrap"]]) {
    const uncited = evidence(wraps);
    expect(at(uncited.containerManifest, "recipients")).toBeDefined();
    expect(uncited.containerManifestHistory[0]).not.toHaveProperty(
      "recipients",
    );
  }
  const apart = containerKekStateEvidence(
    grantedScene as unknown as VerifyContainerKekStateInput,
    [],
    { publicKeyCrossesApart: true },
  ) as { containerManifest: Scene };
  expect(apart.containerManifest).not.toHaveProperty("containerKeyPublicKey");
});

test("a principal head crosses with whether a verified policy holds its state", () => {
  const evidence = (principalPolicies: unknown) =>
    containerKekRecipientEvidence({
      ...childScene,
      principalPolicies,
    } as unknown as DeriveContainerKekRecipientTargetsInput) as {
      containerManifest: { recipients: { principals: unknown[] } };
      parentKekState: Scene;
    };
  expect(
    evidence([GROUP_POLICY]).containerManifest.recipients.principals,
  ).toEqual([[GROUP, true]]);
  expect(evidence([]).containerManifest.recipients.principals).toEqual([
    [GROUP, false],
  ]);
  // A verified state anchors a historical epoch; a cited binding does not.
  expect(at(evidence([]).parentKekState, "anchored")).toBe(true);
  const { accessManifestHash: _, ...binding } = ROOT_KEK;
  const cited = containerKekRecipientEvidence({
    ...childScene,
    parentKekState: binding,
  } as unknown as DeriveContainerKekRecipientTargetsInput) as {
    parentKekState: Scene;
  };
  expect(at(cited.parentKekState, "anchored")).toBe(false);
});

test("a value the caller did not fill in crosses as undefined and is no fault here", async () => {
  const bare = { state: { containerId: "container-root" } };
  const result = await verify({ ...rootScene, containerManifest: bare });
  // The core refuses what it needs and does not have.
  expectVerificationError(result, "invalid_shape");
  const history = await verify({
    ...rootScene,
    containerManifestHistory: [{}],
  });
  expectVerificationError(history, "object_mismatch");
});

test("a state too long to cross is refused, and none is read in part", async () => {
  const refusal = "container KEK state is larger than a keying request carries";
  const long = "a".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH);
  const oneArtifact = await verify({
    ...rootScene,
    wraps: [{ ...ROOT_WRAP, recipientId: long }],
  });
  expectVerificationError(oneArtifact, "invalid_shape");
  expect(oneArtifact.ok ? "" : oneArtifact.error.message).toBe(refusal);
  // A ciphertext of any length is held back, so it is no part of the text.
  const heldBack = await verify({
    ...rootScene,
    wraps: [{ ...ROOT_WRAP, kemCipherText: long }],
  });
  expect(heldBack.ok).toBe(true);
  // Three artifacts that each cross are together more than a request.
  const most = "a".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH - 2000);
  const requests = await requestsOf(async () => {
    const together = await verify({
      ...rootScene,
      keyEpoch: { ...ROOT_KEY_EPOCH, id: most },
      userRecipientKeys: [{ ...ALICE_KEY, userId: most }],
      wraps: [{ ...ROOT_WRAP, recipientId: most }],
    });
    expectVerificationError(together, "invalid_shape");
    expect(together.ok ? "" : together.error.message).toBe(refusal);
  });
  expect(requests).toHaveLength(0);
});

test("an answer that is not what the core says it answers with is a fault, not an acceptance", async () => {
  const { dispatch } = defaultCoreTransport;
  const answering = (rewrite: (answer: string) => string) =>
    spyOn(defaultCoreTransport, "dispatch").mockImplementation((request) => {
      const response = dispatch.call(defaultCoreTransport, request);
      // One byte a character, so that a rewrite keeps every other byte.
      const text = Buffer.from(response).toString("latin1");
      const rewritten = rewrite(text);
      if (rewritten.length !== text.length || rewritten === text) {
        throw new Error("a rewritten answer must differ and keep its length");
      }
      return new Uint8Array(Buffer.from(rewritten, "latin1"));
    });
  // The wrap at an index the request did not hold.
  answering((answer) => answer.replace('"wraps":[0]', '"wraps":[7]'));
  const missing = await verify(rootScene);
  expect(missing.ok).toBe(false);
  expect(missing.ok ? "" : missing.error.message).toContain(
    "@tearleads/core answered",
  );
  mock.restore();
  // The same wrap twice, where the request held two.
  answering((answer) => answer.replace('"wraps":[0,1]', '"wraps":[0,0]'));
  const twice = await verify(grantedScene);
  expect(twice.ok ? "" : twice.error.message).toContain(
    "@tearleads/core answered with wraps that are not the ones",
  );
  mock.restore();
  // A target that is no list of four texts.
  answering((answer) => answer.replace('["user","alice"', '{"user":"alice"'));
  const target = await verify(rootScene);
  expect(target.ok).toBe(false);
  mock.restore();
  expect((await verify(rootScene)).ok).toBe(true);
});

test("recipient targets are derived in one call, as a result and never a throw", async () => {
  const input = rootScene as unknown as DeriveContainerKekRecipientTargetsInput;
  const requests = await requestsOf(async () => {
    const derived = deriveContainerKekRecipientTargets(input);
    if (!derived.ok) throw derived.error;
    expect(derived.value).toEqual([
      {
        recipientKind: "user",
        recipientId: "alice",
        recipientKeyEpochId: ALICE_KEY.recipientKeyEpochId,
        recipientKeyFingerprint: ALICE_KEY.recipientKeyFingerprint,
      },
    ]);
  });
  expect(requests).toHaveLength(1);
  // The derivation does not read the public key, so none crosses.
  expect(requests[0]).not.toContain(KEY_1);
  const refused = deriveContainerKekRecipientTargets({
    ...input,
    userRecipientKeys: [],
  });
  expectVerificationError(refused, "missing_dependency");
});

test("a user key no grant uses is still read, and one that is not well-formed is refused", async () => {
  // The TypeScript returned a key it never serialized. The core answers
  // only with what canonical JSON can say, so it refuses a key whose user
  // id holds a lone surrogate even where no grant is to that user.
  const unused = userKeyOf(userHead("mallory-\ud800"));
  const result = await verify({
    ...rootScene,
    userRecipientKeys: [ALICE_KEY, unused],
  });
  expectVerificationError(result, "invalid_shape");
  const granted = await verify({
    ...grantedScene,
    containerManifest: GRANTED,
    userRecipientKeys: [ALICE_KEY, userKeyOf(userHead("bob"))],
  });
  // Bob's key is of another state than the head the container cites.
  expectVerificationError(granted, "hash_mismatch");
});
