import { expect, test } from "bun:test";
import {
  type CommandResult,
  type CommandRunner,
  createKeychainRecoveryKeyStore,
  IDENTITIES_SERVICE,
  RECOVERY_KEY_SERVICE,
} from "./recoveryKeyStore";

const KEY = "abandon ability able";
const KEY_B = "about above absent";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const INDEX_VALUE = "v1.eyJhY3RpdmUiOm51bGwsImlkZW50aXRpZXMiOltdfQ";
const LOCKED =
  "security: SecKeychainItemCreateFromContent (<default>): User interaction is not allowed.";

interface FakeKeychainOptions {
  /** Drop non-interactive writes so read-back does not match. */
  readonly dropDirectWrites?: boolean;
  /** Every write fails; `security -i` still exits 0, as it does on macOS. */
  readonly locked?: boolean;
  /** `security -i` drops the write and prints this on stderr. */
  readonly interactiveStderr?: string;
}

function fakeKeychain(options: FakeKeychainOptions = {}) {
  const items = new Map<string, string>();
  const calls: { command: readonly string[]; stdin: string | undefined }[] = [];
  const key = (service: string, account: string) => `${service}\0${account}`;
  const result = (
    exitCode: number,
    stdout = "",
    stderr = "",
  ): CommandResult => ({
    exitCode,
    stderr,
    stdout,
  });
  const run: CommandRunner = async (command, stdin) => {
    calls.push({ command, stdin });
    const service = command[command.indexOf("-s") + 1] ?? "";
    const account = command[command.indexOf("-a") + 1] ?? "";
    switch (command[1]) {
      case "find-generic-password": {
        const value = items.get(key(service, account));
        return value === undefined ? result(44) : result(0, `${value}\n`);
      }
      case "delete-generic-password":
        return items.delete(key(service, account)) ? result(0) : result(44);
      case "add-generic-password": {
        if (options.locked) return result(152, "", LOCKED);
        if (!options.dropDirectWrites) {
          items.set(
            key(service, account),
            command[command.indexOf("-w") + 1] ?? "",
          );
        }
        return result(0);
      }
      case "-i": {
        if (options.locked) return result(0, "", LOCKED);
        if (options.interactiveStderr !== undefined) {
          return result(0, "", options.interactiveStderr);
        }
        const match = /-s (\S+) -a (\S+) -w "([^"]*)"\n$/u.exec(stdin ?? "");
        if (match?.[1] && match[2] && match[3] !== undefined) {
          items.set(key(match[1], match[2]), match[3]);
        }
        return result(0);
      }
      default:
        return result(1);
    }
  };
  return { calls, items, store: createKeychainRecoveryKeyStore(run) };
}

test("saving passes the key on stdin, never in an argument", async () => {
  const keychain = fakeKeychain();
  await keychain.store.save("production", FP_A, KEY);

  expect(await keychain.store.read("production", FP_A)).toBe(KEY);
  for (const { command } of keychain.calls) {
    expect(command.join(" ")).not.toContain("abandon");
  }
  expect(keychain.calls[0]?.stdin).toContain(
    `-s ${RECOVERY_KEY_SERVICE} -a production:${FP_A} -w "${KEY}"`,
  );
});

test("reading or removing a missing key reports its absence", async () => {
  const keychain = fakeKeychain();

  expect(await keychain.store.read("staging", FP_A)).toBeNull();
  expect(await keychain.store.remove("staging", FP_A)).toBe(false);
  await keychain.store.save("staging", FP_A, KEY);
  expect(await keychain.store.remove("staging", FP_A)).toBe(true);
  expect(await keychain.store.read("staging", FP_A)).toBeNull();
});

test("keys are kept per target and signing fingerprint", async () => {
  const keychain = fakeKeychain();
  await keychain.store.save("staging", FP_A, KEY);
  await keychain.store.save("staging", FP_B, KEY_B);

  expect(await keychain.store.read("staging", FP_A)).toBe(KEY);
  expect(await keychain.store.read("staging", FP_B)).toBe(KEY_B);
  expect(await keychain.store.read("production", FP_A)).toBeNull();
  await expect(keychain.store.read("staging", "not-a-fp")).rejects.toThrow(
    "A saved recovery key is named for a signing fingerprint.",
  );
});

test("the saved-identities index is kept per target under its own service", async () => {
  const keychain = fakeKeychain();

  expect(await keychain.store.readIndex("production")).toBeNull();
  expect(await keychain.store.removeIndex("production")).toBe(false);
  await keychain.store.saveIndex("production", INDEX_VALUE);
  expect(await keychain.store.readIndex("production")).toBe(INDEX_VALUE);
  expect(await keychain.store.readIndex("staging")).toBeNull();
  expect(keychain.items.has(`${IDENTITIES_SERVICE}\0production`)).toBe(true);
  expect(await keychain.store.removeIndex("production")).toBe(true);
  expect(await keychain.store.readIndex("production")).toBeNull();
});

test("removeLegacy removes a pre-multi-identity single-key item without reading it", async () => {
  const keychain = fakeKeychain();
  keychain.items.set(`${RECOVERY_KEY_SERVICE}\0production`, KEY);

  // Greenfield: per-fingerprint read ignores legacy `-a <target>` items.
  expect(await keychain.store.read("production", FP_A)).toBeNull();
  expect(await keychain.store.removeLegacy("staging")).toBe(false);
  expect(await keychain.store.removeLegacy("production")).toBe(true);
  expect(keychain.items.has(`${RECOVERY_KEY_SERVICE}\0production`)).toBe(false);
});

test("a failed save reports macOS's reason from a throwaway probe write", async () => {
  const keychain = fakeKeychain({ locked: true });

  const error = await keychain.store
    .save("production", FP_A, KEY)
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  const message = error instanceof Error ? error.message : "";
  expect(message).toContain(
    "Could not save the recovery key in the Keychain: security exited 152:",
  );
  expect(message).toContain("User interaction is not allowed.");
  expect(message).toContain("security unlock-keychain");
  expect(message).not.toContain("abandon");
  // The probe carries no secret and leaves nothing behind.
  const probe = keychain.calls.find(
    ({ command }) => command[1] === "add-generic-password",
  );
  expect(probe?.command).toContain("production.probe");
  expect(probe?.command.join(" ")).not.toContain("abandon");
  expect(keychain.items.size).toBe(0);
});

test("a failed index save reports the Keychain error and unlock hint", async () => {
  const locked = fakeKeychain({ locked: true });
  await expect(
    locked.store.saveIndex("production", INDEX_VALUE),
  ).rejects.toThrow("security unlock-keychain");

  const dropped = fakeKeychain({ dropDirectWrites: true });
  await expect(
    dropped.store.saveIndex("production", INDEX_VALUE),
  ).rejects.toThrow(
    "Could not save the saved identities in the Keychain: the Keychain accepted it, but it did not read back.",
  );
});

test("security's own output is shown with the recovery key removed", async () => {
  const keychain = fakeKeychain({
    interactiveStderr: `add-generic-password: rejected "${KEY}"\n`,
  });

  const error = await keychain.store
    .save("production", FP_A, KEY)
    .catch((caught: unknown) => caught);
  const message = error instanceof Error ? error.message : "";
  expect(message).toContain(
    'security exited 0: add-generic-password: rejected "[recovery key]"',
  );
  expect(message).not.toContain("abandon");
  expect(keychain.items.has(`${RECOVERY_KEY_SERVICE}\0production.probe`)).toBe(
    false,
  );
});

test("a silent dropped save says the Keychain itself accepts writes", async () => {
  const keychain = fakeKeychain({ interactiveStderr: "" });

  const error = await keychain.store
    .save("production", FP_A, KEY)
    .catch((caught: unknown) => caught);
  const message = error instanceof Error ? error.message : "";
  expect(message).toBe(
    "Could not save the recovery key in the Keychain: the Keychain accepted a test entry, but the recovery key did not read back.",
  );
});
