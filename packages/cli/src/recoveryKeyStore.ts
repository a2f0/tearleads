import { isSigningFingerprint } from "./signingFingerprint";
import type { TargetName } from "./targets";

/** Where the CLI keeps per-identity recovery keys and each target's index. */
export interface RecoveryKeyStore {
  /** The store as messages name it, such as "the Keychain". */
  readonly label: string;
  read(target: TargetName, signingFingerprint: string): Promise<string | null>;
  readIndex(target: TargetName): Promise<string | null>;
  remove(target: TargetName, signingFingerprint: string): Promise<boolean>;
  removeIndex(target: TargetName): Promise<boolean>;
  /** Removes a pre-multi-identity single-key item stored under `<target>`. */
  removeLegacy(target: TargetName): Promise<boolean>;
  save(
    target: TargetName,
    signingFingerprint: string,
    recoveryKey: string,
  ): Promise<void>;
  saveIndex(target: TargetName, value: string): Promise<void>;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

/** Runs a command, writing `stdin` to it; secrets travel only on stdin. */
export type CommandRunner = (
  command: readonly string[],
  stdin?: string,
) => Promise<CommandResult>;

/** The service every saved recovery key is filed under, one item per identity. */
export const RECOVERY_KEY_SERVICE = "com.tearleads.cli.recovery-key";
/** The service holding each target's saved-identity list and active pointer. */
export const IDENTITIES_SERVICE = "com.tearleads.cli.identities";
// `security` exits 44 when no item matches.
const KEYCHAIN_ITEM_NOT_FOUND = 44;
/** A non-secret value for diagnostic writes, which run under `<target>.probe`. */
export const PROBE_PASSWORD = "tearleads-cli-probe";
const KEYCHAIN_UNLOCK_HINT =
  "If this terminal runs inside tmux, screen, or SSH, run `security unlock-keychain` or use a Terminal window in your desktop session";

/** The account/name under which an identity's recovery key is filed. */
export function recoveryKeyAccount(
  target: TargetName,
  signingFingerprint: string,
): string {
  if (!isSigningFingerprint(signingFingerprint)) {
    throw new Error("A saved recovery key is named for a signing fingerprint.");
  }
  return `${target}:${signingFingerprint}`;
}

const runCommand: CommandRunner = async (command, stdin) => {
  const child = Bun.spawn([...command], {
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stderr, stdout };
};

/**
 * What `security` said about a failure, on one line, with `secret` removed
 * wherever it appears.
 */
function describeFailure(result: CommandResult, secret?: string): string {
  let text = result.stderr;
  if (secret) text = text.split(secret).join("[recovery key]");
  text = text.replace(/\s+/gu, " ").trim();
  return text.length > 0
    ? `security exited ${result.exitCode}: ${text}`
    : `security exited ${result.exitCode} without an error message`;
}

function keychainItemArgs(service: string, account: string): readonly string[] {
  return ["-s", service, "-a", account];
}

async function readKeychainItem(
  run: CommandRunner,
  service: string,
  account: string,
  noun: string,
): Promise<string | null> {
  const result = await run([
    "security",
    "find-generic-password",
    ...keychainItemArgs(service, account),
    "-w",
  ]);
  if (result.exitCode === KEYCHAIN_ITEM_NOT_FOUND) return null;
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not read ${noun} from the Keychain (${describeFailure(result)}).`,
    );
  }
  return result.stdout.trim();
}

async function removeKeychainItem(
  run: CommandRunner,
  service: string,
  account: string,
  noun: string,
): Promise<boolean> {
  const result = await run([
    "security",
    "delete-generic-password",
    ...keychainItemArgs(service, account),
  ]);
  if (result.exitCode === KEYCHAIN_ITEM_NOT_FOUND) return false;
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not remove ${noun} from the Keychain (${describeFailure(result)}).`,
    );
  }
  return true;
}

async function diagnoseSaveFailure(
  run: CommandRunner,
  target: TargetName,
  interactive: CommandResult,
  recoveryKey: string,
): Promise<string> {
  const probeAccount = `${target}.probe`;
  const probe = await run([
    "security",
    "add-generic-password",
    "-U",
    ...keychainItemArgs(RECOVERY_KEY_SERVICE, probeAccount),
    "-w",
    PROBE_PASSWORD,
  ]);
  await run([
    "security",
    "delete-generic-password",
    ...keychainItemArgs(RECOVERY_KEY_SERVICE, probeAccount),
  ]);
  if (probe.exitCode !== 0) {
    return `${describeFailure(probe)}. ${KEYCHAIN_UNLOCK_HINT}`;
  }
  if (interactive.exitCode !== 0 || interactive.stderr.trim().length > 0) {
    return describeFailure(interactive, recoveryKey);
  }
  return "the Keychain accepted a test entry, but the recovery key did not read back";
}

/**
 * The macOS login Keychain, through `security`. Saving a recovery key goes
 * through `security -i` so the secret is read from stdin and never appears in
 * a process argument list. `security -i` reports success even when its command
 * fails, so a failed save repeats the write non-interactively with a throwaway
 * value to learn macOS's reason, then deletes that entry.
 *
 * The saved-identities index holds only non-secret metadata (signing
 * fingerprints, user IDs, and local labels, never recovery keys). Writing it
 * through `add-generic-password -w` avoids `security -i`'s 4 KiB stdin line
 * buffer and gives direct exit codes, at the trade-off that the encoded index
 * is briefly visible in process arguments while `security` runs.
 */
export function createKeychainRecoveryKeyStore(
  run: CommandRunner = runCommand,
): RecoveryKeyStore {
  return {
    label: "the Keychain",
    async read(target, signingFingerprint) {
      return readKeychainItem(
        run,
        RECOVERY_KEY_SERVICE,
        recoveryKeyAccount(target, signingFingerprint),
        "the recovery key",
      );
    },
    async readIndex(target) {
      return readKeychainItem(
        run,
        IDENTITIES_SERVICE,
        target,
        "the saved identities",
      );
    },
    async remove(target, signingFingerprint) {
      return removeKeychainItem(
        run,
        RECOVERY_KEY_SERVICE,
        recoveryKeyAccount(target, signingFingerprint),
        "the recovery key",
      );
    },
    async removeIndex(target) {
      return removeKeychainItem(
        run,
        IDENTITIES_SERVICE,
        target,
        "the saved identities",
      );
    },
    async removeLegacy(target) {
      return removeKeychainItem(
        run,
        RECOVERY_KEY_SERVICE,
        target,
        "the legacy recovery key",
      );
    },
    async save(target, signingFingerprint, recoveryKey) {
      const account = recoveryKeyAccount(target, signingFingerprint);
      // Normalized keys hold only lowercase words and single spaces, so
      // double quotes delimit them safely.
      const result = await run(
        ["security", "-i"],
        `add-generic-password -U -s ${RECOVERY_KEY_SERVICE} -a ${account} -w "${recoveryKey}"\n`,
      );
      const saved = await this.read(target, signingFingerprint).catch(
        () => null,
      );
      if (result.exitCode === 0 && saved === recoveryKey) return;
      const reason = await diagnoseSaveFailure(
        run,
        target,
        result,
        recoveryKey,
      );
      throw new Error(
        `Could not save the recovery key in the Keychain: ${reason}.`,
      );
    },
    async saveIndex(target, value) {
      const result = await run([
        "security",
        "add-generic-password",
        "-U",
        ...keychainItemArgs(IDENTITIES_SERVICE, target),
        "-w",
        value,
      ]);
      if (result.exitCode !== 0) {
        throw new Error(
          `Could not save the saved identities in the Keychain: ${describeFailure(result)}. ${KEYCHAIN_UNLOCK_HINT}.`,
        );
      }
      const saved = await this.readIndex(target).catch(() => null);
      if (saved !== value) {
        throw new Error(
          "Could not save the saved identities in the Keychain: the Keychain accepted it, but it did not read back.",
        );
      }
    },
  };
}
