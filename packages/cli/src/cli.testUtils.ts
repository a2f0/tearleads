import type { CliContext } from "./cliContext";
import type { RecoveryKeyStore } from "./recoveryKeyStore";

function memoryRecoveryKeyStore(): RecoveryKeyStore & {
  readonly items: Map<string, string>;
} {
  const items = new Map<string, string>();
  return {
    items,
    label: "the Keychain",
    read: async (target) => items.get(target) ?? null,
    remove: async (target) => items.delete(target),
    save: async (target, recoveryKey) => {
      items.set(target, recoveryKey);
    },
  };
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
