import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_KEY_EPOCH,
  sealedUserKeyringBytes,
} from "@tearleads/validators/util";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import { verifyUserDeviceChain } from "./userDeviceChain";
import {
  createRotatedUserDeviceChain,
  flipLastBase64Byte,
} from "./userDeviceState.testFixtures";
import {
  normalizeUserDeviceStateBundle,
  verifyUserDeviceStateBundle,
} from "./userDeviceStateBundle";
import {
  type SealedUserKeyring,
  USER_KEYRING_SEAL_SUITE,
  type UserDeviceStateLink,
} from "./userDeviceStateTypes";
import { normalizeSealedUserKeyring } from "./userKeyring";

/*
 * A bundle crosses into `@tearleads/core` as its shape and its three parts,
 * and a chain as requests of links. These tests hold what the adapters do at
 * those seams to what the verifiers decided as one piece.
 */

afterEach(() => {
  mock.restore();
});

function outcome(result: {
  ok: boolean;
  value?: unknown;
  error?: { code: string; message: string };
}): unknown {
  return result.ok
    ? { ok: true }
    : { ok: false, code: result.error?.code, message: result.error?.message };
}

test("a bundle's own properties are judged though its parts cross apart", async () => {
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
  const verify = (bundle: unknown) =>
    verifyUserDeviceStateBundle({
      identity: chain.identity,
      progress: previous,
      bundle: bundle as typeof rotated.bundle,
    });
  expect((await verify(rotated.bundle)).ok).toBe(true);

  const refusal = (keys: string) => ({
    ok: false,
    code: "invalid_shape",
    message: `user device state bundle has unexpected keys: ${keys}`,
  });
  // A property JSON would leave out is still a property the bundle has.
  const hidden = Object.defineProperty({ ...rotated.bundle }, "hidden", {
    value: 1,
    enumerable: false,
  });
  expect(outcome(await verify(hidden))).toEqual(
    refusal("hidden,keyEnvelopes,link,sealedUserKeyring"),
  );
  const marked = { ...rotated.bundle, [Symbol("mark")]: 1 };
  expect(outcome(await verify(marked))).toEqual(
    refusal("Symbol(mark),keyEnvelopes,link,sealedUserKeyring"),
  );
  const { link: _link, ...partial } = rotated.bundle;
  expect(outcome(await verify(partial))).toEqual(
    refusal("keyEnvelopes,sealedUserKeyring"),
  );
  for (const notPlain of [null, [rotated.bundle], new Map(), "bundle"]) {
    expect(outcome(await verify(notPlain))).toEqual({
      ok: false,
      code: "invalid_shape",
      message: "user device state bundle must be a plain object",
    });
  }
  expect(() => normalizeUserDeviceStateBundle(hidden)).toThrow(
    "user device state bundle has unexpected keys",
  );
});

test("a bundle's artifacts are refused behind its link's signature", async () => {
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
  const { link } = rotated.bundle;
  const forged = {
    ...link,
    state: {
      ...link.state,
      signature: flipLastBase64Byte(link.state.signature),
    },
  };
  const verify = (change: object) =>
    verifyUserDeviceStateBundle({
      identity: chain.identity,
      progress: previous,
      bundle: { ...rotated.bundle, ...change },
    });
  verifyHistorySignature.clear();
  expect(outcome(await verify({ keyEnvelopes: [] }))).toMatchObject({
    code: "missing_dependency",
  });
  verifyHistorySignature.clear();
  expect(
    outcome(await verify({ link: forged, keyEnvelopes: [] })),
  ).toMatchObject({ code: "signature_mismatch" });
});

test("a normalized bundle keeps what its link lists and a signature the core cannot answer with", async () => {
  const { rotated } = await createRotatedUserDeviceChain();
  const { bundle } = rotated;
  expect(normalizeUserDeviceStateBundle(bundle)).toEqual(bundle);
  const state = { ...bundle.link.state, signature: "\ud800" };
  const unjudged = {
    ...bundle,
    link: { ...bundle.link, state, userEncryptionPublicKey: { not: "a key" } },
  };
  expect(normalizeUserDeviceStateBundle(unjudged)).toEqual(unjudged);
});

test("a keyring sealed under the last key epoch is within what a request carries", () => {
  const keyring: SealedUserKeyring = {
    version: 1,
    sealingSuite: USER_KEYRING_SEAL_SUITE,
    userId: "123e4567-e89b-42d3-a456-426614174000",
    keyEpoch: MAX_USER_KEY_EPOCH,
    userEncryptionKeyFingerprint: "ab".repeat(32),
    iv: bytesToBase64(new Uint8Array(12)),
    sealed: bytesToBase64(
      new Uint8Array(sealedUserKeyringBytes(MAX_USER_KEY_EPOCH)),
    ),
  };
  expect(normalizeSealedUserKeyring(keyring)).toEqual(keyring);
});

test("links that cannot be read are refused behind the signatures read before them", async () => {
  const { chain } = await createRotatedUserDeviceChain();
  const { identity, links } = chain;
  const [genesis] = links;
  if (!genesis) throw new Error("missing link");
  const forged: UserDeviceStateLink = {
    ...genesis,
    state: {
      ...genesis.state,
      signature: flipLastBase64Byte(genesis.state.signature),
    },
  };
  function* throwing(first: UserDeviceStateLink) {
    yield first;
    throw new Error("the links ran out badly");
  }
  const verify = (first: UserDeviceStateLink) =>
    verifyUserDeviceChain({
      identity,
      links: throwing(first) as unknown as UserDeviceStateLink[],
    });
  verifyHistorySignature.clear();
  expect(outcome(await verify(genesis))).toMatchObject({
    code: "invalid_shape",
    message: "the links ran out badly",
  });
  verifyHistorySignature.clear();
  expect(outcome(await verify(forged))).toMatchObject({
    code: "signature_mismatch",
  });
});

test("an answer of the core that is not an advance is a fault, and never progress", async () => {
  const { chain } = await createRotatedUserDeviceChain();
  const { identity, links } = chain;
  const real = userDeviceStateClient.verifyUserDeviceChain;
  const answerWith = (change: object) => {
    mock.restore();
    spyOn(userDeviceStateClient, "verifyUserDeviceChain").mockImplementation(
      (request) => {
        const response = real(request);
        if (response.outcome.case === "value") {
          Object.assign(response.outcome.value, change);
        }
        return response;
      },
    );
  };
  answerWith({ stateHashes: new Uint8Array(63) });
  expect(outcome(await verifyUserDeviceChain({ identity, links }))).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "@tearleads/core answered with state hashes of no size",
  });
  answerWith({ removedDeviceIndexes: [0] });
  expect(outcome(await verifyUserDeviceChain({ identity, links }))).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "@tearleads/core answered with no advance of a chain",
  });
});

test("a bundle's answer that advanced no chain is a fault, and never a bundle", async () => {
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
  const real = userDeviceStateClient.verifyUserDeviceStateBundle;
  spyOn(
    userDeviceStateClient,
    "verifyUserDeviceStateBundle",
  ).mockImplementation((request) => {
    const response = real(request);
    if (response.outcome.case === "value" && response.outcome.value.advance) {
      response.outcome.value.advance.head = undefined;
    }
    return response;
  });
  // The chain given is verified, and is not the chain this bundle extends.
  const result = await verifyUserDeviceStateBundle({
    identity: chain.identity,
    progress: previous,
    bundle: rotated.bundle,
  });
  expect(outcome(result)).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "@tearleads/core accepted a bundle of no state",
  });
});

test("a normalized bundle whose keys the core misplaced is a fault", async () => {
  const { rotated } = await createRotatedUserDeviceChain();
  const real = userDeviceStateClient.normalizeUserDeviceStateBundle;
  spyOn(
    userDeviceStateClient,
    "normalizeUserDeviceStateBundle",
  ).mockImplementation((request) => {
    const response = real(request);
    if (response.outcome.case === "value") {
      response.outcome.value.addedDeviceKeys.push(
        ...response.outcome.value.addedDeviceKeys,
      );
    }
    return response;
  });
  const bundle = {
    ...rotated.bundle,
    link: {
      ...rotated.bundle.link,
      addedDeviceKeys: [
        {
          deviceId: crypto.randomUUID(),
          signingPublicKey: "s",
          encapsulationPublicKey: "e",
        },
      ],
    },
  };
  expect(() => normalizeUserDeviceStateBundle(bundle)).toThrow(
    "@tearleads/core answered without a bundle's link",
  );
});
