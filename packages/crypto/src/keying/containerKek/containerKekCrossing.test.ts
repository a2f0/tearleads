import { afterEach, expect, mock, test } from "bun:test";
import {
  hash,
  KEY_1,
  userHead,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { verifyContainerKekState } from "./containerKek";
import {
  captureCoreTransportRequests,
  withRewrittenCoreAnswer,
} from "./containerKekScenario.testFixtures";
import type {
  DeriveContainerKekRecipientTargetsInput,
  VerifyContainerKekStateInput,
} from "./containerKekTypes";
import {
  ALICE_KEY,
  BOB_WRAP,
  GRANTED,
  grantedScene,
  ROOT,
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

const occurrences = (text: string, part: string) => text.split(part).length - 1;

const { keyEpoch: ROOT_KEY_EPOCH } = rootScene as { keyEpoch: Scene };

test("a container KEK state is verified in one call, without its ciphertext", async () => {
  const kemCipherText = `kem-${"A".repeat(2088)}`;
  const wrap = { ...ROOT_WRAP, kemCipherText, wrappedKey: "wrapped-key-text" };
  let result: Awaited<ReturnType<typeof verify>> | undefined;
  const requests = await captureCoreTransportRequests(async () => {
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
  // Text longer than any public key is no key, and is not sent as one.
  const long = "A".repeat(20_000);
  const manifest = {
    ...ROOT,
    state: { ...ROOT.state, containerKeyPublicKey: long },
  };
  const result = await verify({ ...rootScene, containerManifest: manifest });
  expect(result.ok ? "" : result.error.message).toBe(
    "Container KEK public key must be canonical ML-KEM-1024",
  );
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
  const requests = await captureCoreTransportRequests(async () => {
    const together = await verify({
      ...rootScene,
      containerManifest: {
        ...ROOT,
        state: { ...ROOT.state, organizationId: most },
      },
      userRecipientKeys: [{ ...ALICE_KEY, userId: most }],
      wraps: [{ ...ROOT_WRAP, recipientId: most }],
    });
    expectVerificationError(together, "invalid_shape");
    expect(together.ok ? "" : together.error.message).toBe(refusal);
  });
  expect(requests).toHaveLength(0);
});

test("an answer that is not what the core says it answers with is a fault, not an acceptance", async () => {
  // The wrap at an index the request did not hold.
  const missing = await withRewrittenCoreAnswer(
    (answer) => answer.replace('"wraps":[0]', '"wraps":[7]'),
    () => verify(rootScene),
  );
  expect(missing.ok).toBe(false);
  expect(missing.ok ? "" : missing.error.message).toContain(
    "@tearleads/core answered",
  );
  // The same wrap twice, where the request held two.
  const twice = await withRewrittenCoreAnswer(
    (answer) => answer.replace('"wraps":[0,1]', '"wraps":[0,0]'),
    () => verify(grantedScene),
  );
  expect(twice.ok ? "" : twice.error.message).toContain(
    "@tearleads/core answered with wraps that are not the ones",
  );
  // A target of five items.
  const five = await withRewrittenCoreAnswer(
    (answer) => answer.replace('["user","alice",', '["user","a","e",'),
    () => verify(rootScene),
  );
  expect(five.ok ? "" : five.error.message).toContain(
    "@tearleads/core answered with a target that is none",
  );
  // A target that is no list of four texts.
  const target = await withRewrittenCoreAnswer(
    (answer) => answer.replace('["user","alice"', '{"user":"alice"'),
    () => verify(rootScene),
  );
  expect(target.ok).toBe(false);
  expect((await verify(rootScene)).ok).toBe(true);
});

test("recipient targets are derived in one call, as a result and never a throw", async () => {
  const input = rootScene as unknown as DeriveContainerKekRecipientTargetsInput;
  const requests = await captureCoreTransportRequests(async () => {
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
