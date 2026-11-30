import { expect, test } from "bun:test";
import { IDENTITIES_SERVICE, RECOVERY_KEY_SERVICE } from "./recoveryKeyStore";
import {
  createSecretServiceRecoveryKeyStore,
  type SecretsApi,
} from "./secretServiceRecoveryKeyStore";

const KEY = "abandon ability able";
const KEY_B = "about above absent";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const INDEX_VALUE = "v1.eyJhY3RpdmUiOm51bGwsImlkZW50aXRpZXMiOltdfQ";
const LOCKED = "Cannot create an item in a locked collection (code: 2)";

interface FakeKeyringOptions {
  /** Every call fails at once, as with no libsecret or no D-Bus session. */
  readonly unavailable?: string;
  /** Writes succeed but are dropped. */
  readonly dropWrites?: boolean;
  /** A refused write echoes this message. */
  readonly writeError?: (value: string) => string;
}

/**
 * Measured against GNOME Keyring: a locked keyring that cannot show its
 * unlock prompt answers lookups with null and deletes with false, and refuses
 * writes.
 */
function fakeKeyring(options: FakeKeyringOptions = {}) {
  const items = new Map<string, string>();
  const writes: { name: string; service: string; value: string }[] = [];
  const state = { locked: false };
  const key = (service: string, name: string) => `${service}\0${name}`;
  const reachable = () => {
    if (options.unavailable) throw new Error(options.unavailable);
  };
  const secrets: SecretsApi = {
    async get({ name, service }) {
      reachable();
      return state.locked ? null : (items.get(key(service, name)) ?? null);
    },
    async delete({ name, service }) {
      reachable();
      return state.locked ? false : items.delete(key(service, name));
    },
    async set({ name, service, value }) {
      reachable();
      writes.push({ name, service, value });
      if (options.writeError) throw new Error(options.writeError(value));
      if (state.locked) throw new Error(LOCKED);
      if (!options.dropWrites) items.set(key(service, name), value);
    },
  };
  return {
    items,
    state,
    store: createSecretServiceRecoveryKeyStore(secrets),
    writes,
  };
}

async function failure(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(Error);
  return error instanceof Error ? error.message : "";
}

test("keys are saved, read, and removed per target and fingerprint", async () => {
  const keyring = fakeKeyring();
  await keyring.store.save("production", FP_A, KEY);
  await keyring.store.save("production", FP_B, KEY_B);

  expect(await keyring.store.read("production", FP_A)).toBe(KEY);
  expect(await keyring.store.read("production", FP_B)).toBe(KEY_B);
  expect(await keyring.store.read("staging", FP_A)).toBeNull();
  expect(await keyring.store.remove("staging", FP_A)).toBe(false);
  expect(await keyring.store.remove("production", FP_A)).toBe(true);
  expect(await keyring.store.read("production", FP_A)).toBeNull();
  expect(await keyring.store.read("production", FP_B)).toBe(KEY_B);
  expect(await keyring.store.remove("production", FP_B)).toBe(true);
  // Confirming an empty answer leaves no probe behind.
  expect([...keyring.items.keys()]).toEqual([]);
});

test("the saved-identities index is saved, read, and removed per target", async () => {
  const keyring = fakeKeyring();

  expect(await keyring.store.readIndex("production")).toBeNull();
  expect(await keyring.store.removeIndex("production")).toBe(false);
  await keyring.store.saveIndex("production", INDEX_VALUE);
  expect(await keyring.store.readIndex("production")).toBe(INDEX_VALUE);
  expect(await keyring.store.readIndex("staging")).toBeNull();
  expect(keyring.items.has(`${IDENTITIES_SERVICE}\0production`)).toBe(true);
  expect(await keyring.store.removeIndex("production")).toBe(true);
  expect(await keyring.store.readIndex("production")).toBeNull();
});

test("removeLegacy removes a pre-multi-identity single-key item and checks keyring lock", async () => {
  const keyring = fakeKeyring();
  keyring.items.set(`${RECOVERY_KEY_SERVICE}\0production`, KEY);

  expect(await keyring.store.read("production", FP_A)).toBeNull();
  expect(await keyring.store.removeLegacy("staging")).toBe(false);
  keyring.state.locked = true;
  expect(await failure(keyring.store.removeLegacy("production"))).toStartWith(
    `Could not remove the legacy recovery key from the keyring, which refused a test write (${LOCKED}).`,
  );
  keyring.state.locked = false;
  expect(await keyring.store.removeLegacy("production")).toBe(true);
  expect(keyring.items.has(`${RECOVERY_KEY_SERVICE}\0production`)).toBe(false);
});

test("a locked keyring is reported, not taken for a missing key or index", async () => {
  const keyring = fakeKeyring();
  await keyring.store.save("production", FP_A, KEY);
  await keyring.store.saveIndex("production", INDEX_VALUE);
  keyring.state.locked = true;

  const read = await failure(keyring.store.read("production", FP_A));
  expect(read).toStartWith(
    `Could not read the recovery key from the keyring, which refused a test write (${LOCKED}).`,
  );
  expect(read).toContain("desktop keyring");
  const readIndex = await failure(keyring.store.readIndex("production"));
  expect(readIndex).toStartWith(
    `Could not read the saved identities from the keyring, which refused a test write (${LOCKED}).`,
  );
  const removed = await failure(keyring.store.remove("production", FP_A));
  expect(removed).toStartWith(
    `Could not remove the recovery key from the keyring, which refused a test write (${LOCKED}).`,
  );
  const removedIndex = await failure(keyring.store.removeIndex("production"));
  expect(removedIndex).toStartWith(
    `Could not remove the saved identities from the keyring, which refused a test write (${LOCKED}).`,
  );
  expect(keyring.items.get(`${RECOVERY_KEY_SERVICE}\0production:${FP_A}`)).toBe(
    KEY,
  );
  // The probe carries no secret.
  const probes = keyring.writes.filter(({ name }) => name.endsWith(".probe"));
  expect(probes.length).toBeGreaterThan(0);
  for (const probe of probes) expect(probe.value).not.toContain("abandon");
});

test("a keyring that cannot be reached names the reason", async () => {
  const keyring = fakeKeyring({
    unavailable: "Cannot autolaunch D-Bus without X11 $DISPLAY",
  });

  expect(await failure(keyring.store.read("production", FP_A))).toStartWith(
    "Could not read the recovery key from the keyring (Cannot autolaunch D-Bus without X11 $DISPLAY).",
  );
});

test("a refused save shows the keyring's reason with the key removed", async () => {
  const keyring = fakeKeyring({
    writeError: (value) => `rejected "${value}"`,
  });

  const message = await failure(keyring.store.save("production", FP_A, KEY));
  expect(message).toStartWith(
    'Could not save the recovery key in the keyring (rejected "[recovery key]").',
  );
  expect(message).not.toContain("abandon");
});

test("a save that does not read back fails", async () => {
  const keyring = fakeKeyring({ dropWrites: true });

  expect(await failure(keyring.store.save("production", FP_A, KEY))).toBe(
    "Could not save the recovery key in the keyring: the keyring accepted it, but it did not read back.",
  );
  expect(
    await failure(keyring.store.saveIndex("production", INDEX_VALUE)),
  ).toBe(
    "Could not save the saved identities in the keyring: the keyring accepted it, but it did not read back.",
  );
});
