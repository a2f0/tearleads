import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  computeAccessEventBodyHash,
  deviceSignerName,
  generateUserDeviceKeys,
  signAccessEvent,
  toFingerprint,
} from "@tearleads/crypto";
import { enrolledUser } from "../../test/helpers/enrolledUser";
import { verifyMutationEvent } from "./containers/mutations/shared/events";
import { verifyDocumentEvent } from "./documents/mutations/shared/verification";
import {
  loadArtifactSignerPublicKey,
  loadSignerPublicKey,
  loadStoredAccessEventSigner,
} from "./signerPublicKey";

const error = (message: string) => new Error(message);

/**
 * A user whose phone was active in states 1 and 2 and removed by state 3,
 * and whose tablet was added by state 2.
 */
async function history() {
  const enrolled = await enrolledUser();
  const { advance, chain, laptop, phone, user, userId } = enrolled;
  const tablet = generateUserDeviceKeys();
  const hashes = [chain.verified.stateHashes.at(-1) ?? ""];
  for (const change of [
    { add: [tablet], signer: laptop },
    { remove: [phone], signer: laptop },
  ]) {
    await advance(change);
    hashes.push(chain.verified.stateHashes.at(-1) ?? "");
  }
  const key = (publicKey: Uint8Array) => toFingerprint(publicKey);
  const resolve = (
    fingerprint: string,
    artifact: { deviceName: string; stored?: boolean },
  ) =>
    loadArtifactSignerPublicKey(db, {
      artifact,
      error,
      fingerprint,
      userId,
    }).then(
      () => true,
      (refusal: unknown) => {
        // Only a refusal counts: a failed statement is a failed test.
        expect(String(refusal)).toBe("Error: Forbidden");
        return false;
      },
    );
  return {
    hashes,
    laptop,
    phone,
    resolve,
    tablet,
    fingerprints: {
      laptop: await key(laptop.signingKeyPair.signingPublicKey),
      phone: await key(phone.signingKeyPair.signingPublicKey),
      root: await key(user.signing.signingPublicKey),
      tablet: await key(tablet.signingKeyPair.signingPublicKey),
    },
    user,
    userId,
  };
}

test("without an artifact only the root key resolves", async () => {
  const { fingerprints, user, userId } = await history();
  const rootOnly = (fingerprint: string) =>
    loadSignerPublicKey(db, { error, fingerprint, userId });
  await expect(rootOnly(fingerprints.root)).resolves.toEqual(
    user.signing.signingPublicKey,
  );
  // An active device's key signs nothing whose device name goes unchecked.
  await expect(rootOnly(fingerprints.laptop)).rejects.toThrow("Forbidden");
});

test("a device key belongs to its own user only", async () => {
  const mine = await history();
  const theirs = await history();
  await expect(
    loadArtifactSignerPublicKey(db, {
      artifact: {
        deviceName: deviceSignerName({
          deviceId: theirs.laptop.deviceId,
          // A state of the claimed user's own chain, so only the device's
          // owner stands between the key and the claim.
          stateHash: mine.hashes[0] ?? "",
        }),
      },
      error,
      fingerprint: theirs.fingerprints.laptop,
      userId: mine.userId,
    }),
  ).rejects.toThrow("Forbidden");
});

test("a submitted artifact's device must be active and cite a state it was active in", async () => {
  const { fingerprints, hashes, laptop, phone, resolve, tablet } =
    await history();
  const [first, second, third] = hashes as [string, string, string];
  const name = (device: { deviceId: string }, stateHash: string) => ({
    deviceName: deviceSignerName({ deviceId: device.deviceId, stateHash }),
  });

  expect(await resolve(fingerprints.laptop, name(laptop, third))).toBe(true);
  expect(await resolve(fingerprints.laptop, name(laptop, first))).toBe(true);
  // Added by the second state, so it cannot have signed under the first.
  expect(await resolve(fingerprints.tablet, name(tablet, first))).toBe(false);
  expect(await resolve(fingerprints.tablet, name(tablet, second))).toBe(true);
  // Removed: nothing it submits now is accepted, whatever it cites.
  expect(await resolve(fingerprints.phone, name(phone, first))).toBe(false);
  // Another device's name, an unknown state, and a free name.
  expect(await resolve(fingerprints.laptop, name(tablet, third))).toBe(false);
  expect(await resolve(fingerprints.laptop, name(laptop, "e".repeat(64)))).toBe(
    false,
  );
  expect(await resolve(fingerprints.laptop, { deviceName: "laptop" })).toBe(
    false,
  );
});

test("a stored artifact verifies for the states its device was active in", async () => {
  const { fingerprints, hashes, phone, resolve, userId } = await history();
  const [first, second, third] = hashes as [string, string, string];
  const stored = (stateHash: string) => ({
    deviceName: deviceSignerName({ deviceId: phone.deviceId, stateHash }),
    stored: true,
  });
  expect(await resolve(fingerprints.phone, stored(first))).toBe(true);
  await expect(
    loadArtifactSignerPublicKey(db, {
      artifact: stored(first),
      error,
      fingerprint: fingerprints.phone,
      userId,
    }),
  ).resolves.toEqual(phone.signingKeyPair.signingPublicKey);
  expect(await resolve(fingerprints.phone, stored(second))).toBe(true);
  // The state that removed it, and anything after.
  expect(await resolve(fingerprints.phone, stored(third))).toBe(false);
});

test("the root key signs under any name but a device's", async () => {
  const { fingerprints, hashes, laptop, resolve } = await history();
  expect(
    await resolve(fingerprints.root, {
      deviceName: `signing-key:${fingerprints.root}`,
    }),
  ).toBe(true);
  expect(
    await resolve(fingerprints.root, {
      deviceName: deviceSignerName({
        deviceId: laptop.deviceId,
        stateHash: hashes[0] ?? "",
      }),
    }),
  ).toBe(false);
});

test("a state of another user's chain is no citation", async () => {
  const mine = await history();
  const theirs = await history();
  expect(
    await mine.resolve(mine.fingerprints.laptop, {
      deviceName: deviceSignerName({
        deviceId: mine.laptop.deviceId,
        stateHash: theirs.hashes[0] ?? "",
      }),
    }),
  ).toBe(false);
});

/** An access event over an empty body, signed as the caller says. */
async function signedEvent(input: {
  readonly eventType: "container.grant" | "document.link";
  readonly fingerprint: string;
  readonly privateKey: Uint8Array;
  readonly signerDeviceId: string;
  readonly userId: string;
}) {
  const body = {};
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: crypto.randomUUID(),
      eventType: input.eventType,
      objectKind:
        input.eventType === "container.grant" ? "container" : "document",
      objectId: crypto.randomUUID(),
      organizationId: crypto.randomUUID(),
      previousManifestHash: null,
      dependencyManifestHashes: [],
      bodyHash: await computeAccessEventBodyHash(body),
      signerUserId: input.userId,
      signerDeviceId: input.signerDeviceId,
      signerKeyFingerprint: input.fingerprint,
      signedAt: "2026-12-02T12:00:00.000Z",
    },
    input.privateKey,
  );
  // As a request carries it: a plain record.
  return { body, event: { ...event } };
}

test("submitted container and document events check the signer's device name", async () => {
  const { fingerprints, hashes, laptop, user, userId } = await history();
  const rootSigned = (
    eventType: "container.grant" | "document.link",
    signerDeviceId: string,
  ) =>
    signedEvent({
      eventType,
      fingerprint: fingerprints.root,
      privateKey: user.signing.signingPrivateKey,
      signerDeviceId,
      userId,
    });
  const deviceName = deviceSignerName({
    deviceId: laptop.deviceId,
    stateHash: hashes[0] ?? "",
  });
  const session = { fingerprint: fingerprints.root, userId };
  const container = (request: Awaited<ReturnType<typeof rootSigned>>) =>
    db.transaction((tx) =>
      verifyMutationEvent(tx, {
        ...session,
        expectedEventType: "container.grant",
        request,
      } as Parameters<typeof verifyMutationEvent>[1]),
    );
  const document = (request: Awaited<ReturnType<typeof rootSigned>>) =>
    db.transaction((tx) =>
      verifyDocumentEvent({ ...session, ...request, executor: tx }),
    );

  await expect(
    container(await rootSigned("container.grant", "laptop")),
  ).resolves.toBeDefined();
  await expect(
    container(await rootSigned("container.grant", deviceName)),
  ).rejects.toThrow("Forbidden");
  await expect(
    document(await rootSigned("document.link", "laptop")),
  ).resolves.toBeDefined();
  await expect(
    document(await rootSigned("document.link", deviceName)),
  ).rejects.toThrow("Forbidden");
});

test("a submitted event signed by a device resolves under that device's session", async () => {
  const { fingerprints, hashes, laptop, phone, userId } = await history();
  const [first, , third] = hashes as [string, string, string];
  const submit = async (
    device: typeof laptop,
    fingerprint: string,
    stateHash: string,
  ) => {
    const request = await signedEvent({
      eventType: "container.grant",
      fingerprint,
      privateKey: device.signingKeyPair.signingPrivateKey,
      signerDeviceId: deviceSignerName({
        deviceId: device.deviceId,
        stateHash,
      }),
      userId,
    });
    // The session a device signed in with, once sessions record its key.
    return db.transaction((tx) =>
      verifyMutationEvent(tx, {
        expectedEventType: "container.grant",
        fingerprint,
        request,
        userId,
      } as Parameters<typeof verifyMutationEvent>[1]),
    );
  };

  const verified = await submit(laptop, fingerprints.laptop, third);
  expect(verified.event.signerKeyFingerprint).toBe(fingerprints.laptop);
  // A removed device submits nothing, even citing a state it was active in.
  await expect(submit(phone, fingerprints.phone, first)).rejects.toThrow(
    "Forbidden",
  );
});

test("a stored event of a removed device resolves by its citation", async () => {
  const { fingerprints, hashes, phone, userId } = await history();
  const signer = async (stateHash: string) => {
    const { event } = await signedEvent({
      eventType: "document.link",
      fingerprint: fingerprints.phone,
      privateKey: phone.signingKeyPair.signingPrivateKey,
      signerDeviceId: deviceSignerName({
        deviceId: phone.deviceId,
        stateHash,
      }),
      userId,
    });
    return loadStoredAccessEventSigner(db, { error, event });
  };

  await expect(signer(hashes[0] ?? "")).resolves.toEqual(
    phone.signingKeyPair.signingPublicKey,
  );
  // The state that removed the phone.
  await expect(signer(hashes[2] ?? "")).rejects.toThrow("Forbidden");
});
