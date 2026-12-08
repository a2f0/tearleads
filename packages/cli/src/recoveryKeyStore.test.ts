import { expect, test } from "bun:test";
import {
  type NativeKeychainBackend,
  NativeKeychainError,
  type NativeKeychainErrorKind,
} from "@tearleads/core/native";
import {
  createNativeRecoveryKeyStore,
  IDENTITIES_SERVICE,
  type KeychainPlatform,
  RECOVERY_KEY_SERVICE,
} from "./recoveryKeyStore";

const KEY = "abandon ability able";
const KEY_B = "about above absent";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const INDEX_VALUE = "v1.eyJhY3RpdmUiOm51bGwsImlkZW50aXRpZXMiOltdfQ";

interface FakeKeychainOptions {
  readonly dropWrites?: boolean;
  readonly failError?: (
    op: "get" | "set" | "delete",
    secret?: string,
  ) => { readonly kind: NativeKeychainErrorKind; readonly message: string };
  readonly platform?: KeychainPlatform;
}

function fakeKeychain(options: FakeKeychainOptions = {}) {
  const items = new Map<string, string>();
  const key = (service: string, account: string) => `${service}\0${account}`;
  const maybeThrow = (op: "get" | "set" | "delete", secret?: string) => {
    const failure = options.failError?.(op, secret);
    if (failure) {
      throw new NativeKeychainError(failure.kind, failure.message);
    }
  };
  const backend: NativeKeychainBackend = {
    delete(service, account) {
      maybeThrow("delete");
      return items.delete(key(service, account));
    },
    get(service, account) {
      maybeThrow("get");
      return items.get(key(service, account)) ?? null;
    },
    set(service, account, secret) {
      maybeThrow("set", secret);
      if (!options.dropWrites) {
        items.set(key(service, account), secret);
      }
    },
  };
  return {
    items,
    store: createNativeRecoveryKeyStore({
      backend,
      platform: options.platform ?? "darwin",
    }),
  };
}

test.each<KeychainPlatform>(["darwin", "linux"])(
  "keys and indexes round-trip per target and fingerprint (%s)",
  async (platform) => {
    const keychain = fakeKeychain({ platform });
    expect(keychain.store.label).toBe(
      platform === "darwin" ? "the Keychain" : "the keyring",
    );

    expect(await keychain.store.read("staging", FP_A)).toBeNull();
    expect(await keychain.store.remove("staging", FP_A)).toBe(false);

    await keychain.store.save("staging", FP_A, KEY);
    await keychain.store.save("staging", FP_B, KEY_B);
    expect(await keychain.store.read("staging", FP_A)).toBe(KEY);
    expect(await keychain.store.read("staging", FP_B)).toBe(KEY_B);
    expect(await keychain.store.read("production", FP_A)).toBeNull();
    expect(keychain.items.has(`${RECOVERY_KEY_SERVICE}\0staging:${FP_A}`)).toBe(
      true,
    );

    expect(await keychain.store.remove("staging", FP_A)).toBe(true);
    expect(await keychain.store.read("staging", FP_A)).toBeNull();
    expect(await keychain.store.read("staging", FP_B)).toBe(KEY_B);

    await expect(keychain.store.read("staging", "not-a-fp")).rejects.toThrow(
      "A saved recovery key is named for a signing fingerprint.",
    );

    expect(await keychain.store.readIndex("production")).toBeNull();
    expect(await keychain.store.removeIndex("production")).toBe(false);
    await keychain.store.saveIndex("production", INDEX_VALUE);
    expect(await keychain.store.readIndex("production")).toBe(INDEX_VALUE);
    expect(await keychain.store.readIndex("staging")).toBeNull();
    expect(keychain.items.has(`${IDENTITIES_SERVICE}\0production`)).toBe(true);
    expect(await keychain.store.removeIndex("production")).toBe(true);
    expect(await keychain.store.readIndex("production")).toBeNull();
  },
);

test("removeLegacy removes a pre-multi-identity single-key item without reading it", async () => {
  const keychain = fakeKeychain();
  keychain.items.set(`${RECOVERY_KEY_SERVICE}\0production`, KEY);

  expect(await keychain.store.read("production", FP_A)).toBeNull();
  expect(await keychain.store.removeLegacy("staging")).toBe(false);
  expect(await keychain.store.removeLegacy("production")).toBe(true);
  expect(keychain.items.has(`${RECOVERY_KEY_SERVICE}\0production`)).toBe(false);
});

test("locked macOS Keychain surfaces OS reason and unlock hint without leaking secret", async () => {
  const keychain = fakeKeychain({
    failError: () => ({
      kind: "locked",
      message: "Keychain OSStatus -25308: User interaction is not allowed.",
    }),
    platform: "darwin",
  });

  const saveError = await keychain.store
    .save("production", FP_A, KEY)
    .catch((caught: unknown) => caught);
  const saveMessage = saveError instanceof Error ? saveError.message : "";
  expect(saveMessage).toContain(
    "Could not save the recovery key in the Keychain (Keychain OSStatus -25308: User interaction is not allowed.).",
  );
  expect(saveMessage).toContain("security unlock-keychain");
  expect(saveMessage).toContain("Keychain Access");
  expect(saveMessage).not.toContain("abandon");

  await expect(keychain.store.read("production", FP_A)).rejects.toThrow(
    "security unlock-keychain",
  );
  await expect(
    keychain.store.saveIndex("production", INDEX_VALUE),
  ).rejects.toThrow("security unlock-keychain");
});

test("unsupported platform surfaces native unavailable error without spoofing macOS", async () => {
  const unsupported = fakeKeychain({
    failError: () => ({
      kind: "unavailable",
      message: "Native OS keychain is supported on macOS and Linux only.",
    }),
    platform: "other",
  });
  expect(unsupported.store.label).toBe("the credential store");
  await expect(unsupported.store.read("production", FP_A)).rejects.toThrow(
    "Could not read the recovery key from the credential store (Native OS keychain is supported on macOS and Linux only.).",
  );
});

test("locked or unavailable Linux Secret Service surfaces desktop keyring hint", async () => {
  const locked = fakeKeychain({
    failError: () => ({
      kind: "locked",
      message: "SS Error: object locked",
    }),
    platform: "linux",
  });

  await expect(locked.store.read("production", FP_A)).rejects.toThrow(
    "Could not read the recovery key from the keyring (SS Error: object locked).",
  );
  await expect(locked.store.readIndex("production")).rejects.toThrow(
    "desktop keyring",
  );
  await expect(locked.store.remove("production", FP_A)).rejects.toThrow(
    "desktop keyring",
  );
  await expect(locked.store.removeLegacy("production")).rejects.toThrow(
    "desktop keyring",
  );

  const unavailable = fakeKeychain({
    failError: () => ({
      kind: "unavailable",
      message: "no secret service provider or dbus session found",
    }),
    platform: "linux",
  });
  await expect(unavailable.store.read("production", FP_A)).rejects.toThrow(
    "Could not read the recovery key from the keyring (no secret service provider or dbus session found).",
  );
});

test("backend errors echoing the recovery key redact it before throwing", async () => {
  const keychain = fakeKeychain({
    failError: (_op, secret) => ({
      kind: "keychain",
      message: `rejected "${secret ?? ""}"\n`,
    }),
    platform: "darwin",
  });

  const error = await keychain.store
    .save("production", FP_A, KEY)
    .catch((caught: unknown) => caught);
  const message = error instanceof Error ? error.message : "";
  expect(message).toContain(
    'Could not save the recovery key in the Keychain (rejected "[recovery key]").',
  );
  expect(message).not.toContain("abandon");
});

test("dropped writes fail read-back verification on both platforms", async () => {
  const mac = fakeKeychain({ dropWrites: true, platform: "darwin" });
  await expect(mac.store.save("production", FP_A, KEY)).rejects.toThrow(
    "Could not save the recovery key in the Keychain: the Keychain accepted it, but it did not read back.",
  );
  await expect(mac.store.saveIndex("production", INDEX_VALUE)).rejects.toThrow(
    "Could not save the saved identities in the Keychain: the Keychain accepted it, but it did not read back.",
  );

  const linux = fakeKeychain({ dropWrites: true, platform: "linux" });
  await expect(linux.store.save("production", FP_A, KEY)).rejects.toThrow(
    "Could not save the recovery key in the keyring: the keyring accepted it, but it did not read back.",
  );
});
