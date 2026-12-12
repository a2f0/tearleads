import { createMemoryBlobStore, Tearleads } from "@tearleads/client-sdk";
import type { CliContext } from "./cliContext";
import type { SavedIdentity } from "./identityIndex";
import { openLocalDatabase } from "./localDatabase";
import { type RecoveryKeyStore, recoveryKeyAccount } from "./recoveryKeyStore";
import { saveIdentity } from "./savedIdentities";
import { deriveSigningFingerprint } from "./signingFingerprint";
import type { TargetName } from "./targets";

const DUMMY_FINGERPRINT = "0".repeat(64);
/**
 * Matches the 120s sync watchdog (and bob-and-alice's API server) so parallel
 * CI contention never hits Bun's 10s default socket idle timeout (ECONNRESET).
 */
const CLI_TEST_SERVER_IDLE_TIMEOUT_SECONDS = 120;

export function serveCliTestApi(
  fetch: (
    request: Request,
    server: Bun.Server<undefined>,
  ) => Response | Promise<Response>,
): Bun.Server<undefined> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: CLI_TEST_SERVER_IDLE_TIMEOUT_SECONDS,
    fetch,
  });
}

/**
 * Signs in to the API with `seedPhrase` as a new in-memory install, as a
 * person's other device would, runs `work`, and signs out.
 */
export async function signInTestDevice<T>(
  apiBaseUrl: string,
  seedPhrase: string,
  work: (sdk: Tearleads) => Promise<T>,
): Promise<T> {
  const database = await openLocalDatabase();
  const sdk = new Tearleads({
    apiBaseUrl,
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { client: database.client, id: crypto.randomUUID() },
    identityProvisioning: "manual",
    logger: { log: () => undefined, logError: () => undefined },
  });
  try {
    await sdk.identity.importSeedPhrase(seedPhrase);
    if (!(await sdk.session.login())) throw new Error("could not sign in");
    return await work(sdk);
  } finally {
    await sdk.session.logoutRemote();
    sdk.dispose();
    database.close();
  }
}

export interface MemoryRecoveryKeyStore extends RecoveryKeyStore {
  /** Encoded per-target identity indexes, keyed by target. */
  readonly indexes: Map<TargetName, string>;
  /** Saved recovery keys, keyed by `${target}:${signingFingerprint}`. */
  readonly items: Map<string, string>;
  /** Pre-multi-identity single-key items, keyed by target. */
  readonly legacyItems: Map<TargetName, string>;
}

function memoryRecoveryKeyStore(): MemoryRecoveryKeyStore {
  const items = new Map<string, string>();
  const indexes = new Map<TargetName, string>();
  const legacyItems = new Map<TargetName, string>();
  return {
    indexes,
    items,
    label: "the Keychain",
    legacyItems,
    read: async (target, signingFingerprint) =>
      items.get(recoveryKeyAccount(target, signingFingerprint)) ?? null,
    readIndex: async (target) => indexes.get(target) ?? null,
    remove: async (target, signingFingerprint) =>
      items.delete(recoveryKeyAccount(target, signingFingerprint)),
    removeIndex: async (target) => indexes.delete(target),
    removeLegacy: async (target) => legacyItems.delete(target),
    save: async (target, signingFingerprint, recoveryKey) => {
      items.set(recoveryKeyAccount(target, signingFingerprint), recoveryKey);
    },
    saveIndex: async (target, value) => {
      indexes.set(target, value);
    },
  };
}

/**
 * Saves an identity into `keyStore` for tests without calling `login`.
 * Derives the signing fingerprint for valid 24-word recovery keys; short
 * placeholder keys in unit tests use `options.signingFingerprint` or a dummy.
 */
export async function saveTestIdentity(
  keyStore: RecoveryKeyStore,
  target: TargetName,
  recoveryKey: string,
  options: {
    readonly label?: string;
    readonly signingFingerprint?: string;
    readonly userId?: string;
  } = {},
): Promise<SavedIdentity> {
  let signingFingerprint = options.signingFingerprint;
  if (signingFingerprint === undefined) {
    try {
      signingFingerprint = await deriveSigningFingerprint(recoveryKey);
    } catch {
      signingFingerprint = DUMMY_FINGERPRINT;
    }
  }
  return saveIdentity(keyStore, target, {
    label: options.label,
    recoveryKey,
    signingFingerprint,
    userId: options.userId ?? "00000000-0000-0000-0000-000000000000",
  });
}

export function testContext(
  options: {
    readonly apiBaseUrl?: string;
    /** The terminal's answer to a question; without it, nothing can be asked. */
    readonly answer?: string;
    /** Where local data is kept; without it, the platform has no place. */
    readonly dataDir?: string;
    readonly password?: string;
    readonly recoveryKey?: string;
    /** False to stand for piped stdin; prompts answer as a terminal would. */
    readonly stdinIsTerminal?: boolean;
    /** How long a command waits for a busy store; the default when absent. */
    readonly storeWaitMs?: number;
  } = {},
) {
  const output: { questions: string[]; stderr: string[]; stdout: string[] } = {
    questions: [],
    stderr: [],
    stdout: [],
  };
  const keyStore = memoryRecoveryKeyStore();
  const context: CliContext = {
    apiBaseUrl: () => options.apiBaseUrl ?? "http://127.0.0.1:9",
    dataDir: options.dataDir ?? null,
    keyStore,
    readPassword: async () => {
      if (options.password === undefined) {
        throw new Error("no password supplied");
      }
      return options.password;
    },
    readRecoveryKey: async () => {
      if (options.recoveryKey === undefined) {
        throw new Error("no recovery key supplied");
      }
      return options.recoveryKey;
    },
    stderr: (line) => output.stderr.push(line),
    stdinIsTerminal: options.stdinIsTerminal ?? true,
    stdout: (line) => output.stdout.push(line),
    ...(options.storeWaitMs === undefined
      ? {}
      : { storeWaitMs: options.storeWaitMs }),
    ...(options.answer === undefined
      ? {}
      : {
          readLine: async (question: string) => {
            output.questions.push(question);
            return options.answer ?? null;
          },
        }),
  };
  return { context, keyStore, output };
}
