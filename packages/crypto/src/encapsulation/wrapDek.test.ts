import { expect, test } from "bun:test";
import { pqcClient } from "../primitives/pqcClient";
import { generateKemKeyPair } from "./generateKeyPair";
import type { RecipientEntry } from "./types";
import { unwrapDek } from "./unwrapDek";
import { wrapDekForRecipients } from "./wrapDek";

function keyPair(offset: number) {
  return generateKemKeyPair(
    new Uint8Array(64).map((_, index) => (index + offset) & 0xff),
  );
}

const alice = keyPair(0);
const bob = keyPair(1);
const carol = keyPair(2);
const dek = new Uint8Array(32).map((_, index) => (index * 17 + 5) & 0xff);

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection");
}

function withWrappedKey(
  entry: RecipientEntry,
  wrappedKey: Uint8Array,
): RecipientEntry {
  return { ...entry, wrappedKey };
}

function tampered(entry: RecipientEntry): RecipientEntry {
  const wrappedKey = entry.wrappedKey.slice();
  wrappedKey[0] = (wrappedKey[0] ?? 0) ^ 0x01;
  return withWrappedKey(entry, wrappedKey);
}

test("each recipient unwraps the key from a shared list and an outsider does not", async () => {
  const wrapped = await wrapDekForRecipients(dek, [
    alice.publicKey,
    bob.publicKey,
  ]);
  expect(wrapped).toHaveLength(2);
  expect(wrapped.map((entry) => entry.wrappedKey.length)).toEqual([48, 48]);
  expect(await unwrapDek(wrapped, alice.secretKey)).toEqual(dek);
  expect(await unwrapDek(wrapped, bob.secretKey)).toEqual(dek);
  await expect(unwrapDek(wrapped, carol.secretKey)).rejects.toThrow(
    "No matching recipient entry found for this secret key",
  );
  await expect(unwrapDek([], alice.secretKey)).rejects.toThrow(
    "No matching recipient entry found for this secret key",
  );
});

test("a wrap is refused with the message its callers match on", async () => {
  await expect(
    wrapDekForRecipients(new Uint8Array(), [alice.publicKey]),
  ).rejects.toThrow("Wrapped key material must not be empty");
  await expect(wrapDekForRecipients(dek, [])).rejects.toThrow(
    "At least one recipient public key is required",
  );
  // A wrong length is reported at its index, before a duplicate is.
  await expect(
    wrapDekForRecipients(dek, [
      alice.publicKey,
      alice.publicKey,
      bob.publicKey.subarray(1),
    ]),
  ).rejects.toThrow("Recipient public key[2] has invalid length");
  await expect(
    wrapDekForRecipients(dek, [
      alice.publicKey,
      bob.publicKey,
      alice.publicKey,
    ]),
  ).rejects.toThrow("Recipient public keys must be unique");
  await expect(
    wrapDekForRecipients(dek, [new Uint8Array(1568).fill(0xff)]),
  ).rejects.toThrow("invalid ML-KEM-1024 public key");
});

test("an unwrap is refused with the message its callers match on", async () => {
  const [entry] = await wrapDekForRecipients(dek, [alice.publicKey]);
  if (!entry) throw new Error("Expected one wrapped entry");
  const other = (await wrapDekForRecipients(dek, [bob.publicKey]))[0];
  if (!other) throw new Error("Expected one wrapped entry");

  // Once alone, where the core finds the entry, and once in a longer list,
  // which is narrowed to that entry before the core sees it.
  for (const list of [
    (target: RecipientEntry) => [target],
    (target: RecipientEntry) => [other, target],
  ]) {
    await expect(
      unwrapDek(list(entry), alice.secretKey.subarray(1)),
    ).rejects.toThrow("ML-KEM-1024 secret key has invalid length");
    await expect(
      unwrapDek(
        list({ ...entry, kemCipherText: entry.kemCipherText.subarray(1) }),
        alice.secretKey,
      ),
    ).rejects.toThrow("Recipient KEM ciphertext has invalid length");
    await expect(
      unwrapDek(
        list(withWrappedKey(entry, entry.wrappedKey.subarray(0, 15))),
        alice.secretKey,
      ),
    ).rejects.toThrow("Wrapped key ciphertext is too short");

    // A failed tag keeps the name WebCrypto gave it.
    const error = await rejection(
      unwrapDek(list(tampered(entry)), alice.secretKey),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "OperationError" });
  }
});

test("the first entry carrying the key's fingerprint is the one unwrapped", async () => {
  const [entry] = await wrapDekForRecipients(dek, [alice.publicKey]);
  const [other] = await wrapDekForRecipients(dek, [bob.publicKey]);
  if (!entry || !other) throw new Error("Expected wrapped entries");
  const decoy = tampered(entry);

  expect(await unwrapDek([other, entry, decoy], alice.secretKey)).toEqual(dek);
  expect(
    await rejection(unwrapDek([other, decoy, entry], alice.secretKey)),
  ).toMatchObject({ name: "OperationError" });
});

test("an authenticated but empty key is refused as empty", async () => {
  // `wrapDekForRecipients` never wraps an empty key, but anyone holding the
  // public key can: encapsulate, then seal nothing under the shared secret.
  const [entry] = await wrapDekForRecipients(dek, [alice.publicKey]);
  if (!entry) throw new Error("Expected one wrapped entry");
  const { ciphertext: kemCipherText, sharedSecret } =
    pqcClient.mlKem1024Encapsulate({ publicKey: alice.publicKey });
  const wrappingKey = await crypto.subtle.importKey(
    "raw",
    sharedSecret.slice(),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const emptyWrap: RecipientEntry = {
    keyFingerprint: entry.keyFingerprint,
    kemCipherText,
    wrappedKey: new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: kemCipherText.slice(0, 12) },
        wrappingKey,
        new Uint8Array(),
      ),
    ),
  };
  await expect(unwrapDek([emptyWrap], alice.secretKey)).rejects.toThrow(
    "Wrapped key material is empty",
  );
});

test("a list longer than one core call wraps every recipient and keeps its refusals", async () => {
  // 130 recipients cross in two calls of 128 and 2.
  const pairs = Array.from({ length: 130 }, (_, index) => keyPair(index + 10));
  const publicKeys = pairs.map((pair) => pair.publicKey);
  const wrapped = await wrapDekForRecipients(dek, publicKeys);
  expect(wrapped).toHaveLength(130);
  for (const index of [0, 127, 128, 129]) {
    const secretKey = pairs[index]?.secretKey ?? new Uint8Array();
    expect(await unwrapDek(wrapped, secretKey)).toEqual(dek);
  }

  // A repeated key in the second call, and a short one, at its own index.
  const repeated = [...publicKeys];
  repeated[129] = publicKeys[0] ?? new Uint8Array();
  await expect(wrapDekForRecipients(dek, repeated)).rejects.toThrow(
    "Recipient public keys must be unique",
  );
  const short = [...publicKeys];
  short[129] = publicKeys[129]?.subarray(1) ?? new Uint8Array();
  await expect(wrapDekForRecipients(dek, short)).rejects.toThrow(
    "Recipient public key[129] has invalid length",
  );
});
