import { expect, test } from "bun:test";
import { decryptAsRecipient } from "./decryptAsRecipient";
import { encryptForRecipients } from "./encryptForRecipients";
import { generateKemKeyPair } from "./generateKeyPair";
import type { EncryptedEnvelope } from "./types";
import { wrapDekForRecipients } from "./wrapDek";

const alice = generateKemKeyPair(new Uint8Array(64).fill(0x11));
const bob = generateKemKeyPair(new Uint8Array(64).fill(0x22));
const payload = new Uint8Array(1024).map((_, index) => (index * 19 + 2) & 0xff);

function flipFirstByte(bytes: Uint8Array): Uint8Array {
  const copy = bytes.slice();
  copy[0] = (copy[0] ?? 0) ^ 0x01;
  return copy;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection");
}

test("a malformed envelope is refused with the message its callers match on", async () => {
  const envelope = await encryptForRecipients(payload, [
    alice.publicKey,
    bob.publicKey,
  ]);
  const refused = (
    changed: Partial<EncryptedEnvelope>,
    secretKey: Uint8Array,
  ) =>
    expect(decryptAsRecipient({ ...envelope, ...changed }, secretKey)).rejects;

  await refused({}, alice.secretKey.subarray(1)).toThrow(
    "ML-KEM-1024 secret key has invalid length",
  );
  await refused({ iv: envelope.iv.subarray(1) }, alice.secretKey).toThrow(
    "Encrypted envelope IV has invalid length",
  );
  await refused(
    { ciphertext: envelope.ciphertext.subarray(0, 15) },
    alice.secretKey,
  ).toThrow("Encrypted envelope ciphertext is too short");
  await refused(
    {
      recipients: envelope.recipients.map((recipient) => ({
        ...recipient,
        wrappedKey: recipient.wrappedKey.subarray(0, 15),
      })),
    },
    bob.secretKey,
  ).toThrow("Wrapped payload key ciphertext is too short");
  await refused(
    {
      recipients: envelope.recipients.map((recipient) => ({
        ...recipient,
        kemCipherText: recipient.kemCipherText.subarray(1),
      })),
    },
    bob.secretKey,
  ).toThrow("Recipient KEM ciphertext has invalid length");
  // A payload key of the wrong size, correctly wrapped to the recipient.
  await refused(
    {
      recipients: await wrapDekForRecipients(new Uint8Array(16).fill(7), [
        alice.publicKey,
      ]),
    },
    alice.secretKey,
  ).toThrow("Wrapped payload key has invalid length");
});

test("a tampered payload or payload key rejects with an OperationError", async () => {
  const envelope = await encryptForRecipients(payload, [
    alice.publicKey,
    bob.publicKey,
  ]);
  expect(await decryptAsRecipient(envelope, bob.secretKey)).toEqual(payload);

  // The payload is opened by WebCrypto and its key by the Rust core: both
  // report a failed tag under the same name.
  const tamperedEnvelopes: EncryptedEnvelope[] = [
    { ...envelope, ciphertext: flipFirstByte(envelope.ciphertext) },
    { ...envelope, iv: flipFirstByte(envelope.iv) },
    {
      ...envelope,
      recipients: envelope.recipients.map((recipient) => ({
        ...recipient,
        wrappedKey: flipFirstByte(recipient.wrappedKey),
      })),
    },
  ];
  for (const tampered of tamperedEnvelopes) {
    const error = await rejection(decryptAsRecipient(tampered, bob.secretKey));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "OperationError" });
  }
});
