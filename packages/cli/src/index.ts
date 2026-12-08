import { homedir } from "node:os";
import { installNativeCoreTransport } from "@tearleads/core/native";
import { commandNameFromArgv, runCli } from "./cli";

installNativeCoreTransport();

import type { CliContext } from "./cliContext";
import { readLine, readPassword, readSecret } from "./prompt";
import { createKeychainRecoveryKeyStore } from "./recoveryKeyStore";
import { createSecretServiceRecoveryKeyStore } from "./secretServiceRecoveryKeyStore";
import { runSeedCommandWithDeadline } from "./seedCommandLifetime";
import { resolveDataDir } from "./storage/storagePaths";
import { targets } from "./targets";

const { platform } = process;
if (
  platform !== "darwin" &&
  platform !== "linux" &&
  !process.argv.slice(2).includes("--key-stdin")
) {
  console.error(
    "tearleads keeps recovery keys in the macOS Keychain or a Linux desktop keyring only.",
  );
  process.exit(1);
}

const { TEARLEADS_TRACE } = process.env;
const argv = process.argv.slice(2);
let dataDir: string | null;
try {
  dataDir = resolveDataDir({ env: process.env, homeDir: homedir(), platform });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const context: CliContext = {
  apiBaseUrl: (target) => targets[target],
  dataDir,
  keyStore:
    platform === "linux"
      ? createSecretServiceRecoveryKeyStore()
      : createKeychainRecoveryKeyStore(),
  readLine,
  readPassword,
  readRecoveryKey: readSecret,
  // Written directly, not through `console`, which tracing labels.
  stderr: (line) => process.stderr.write(`${line}\n`),
  stdinIsTerminal: process.stdin.isTTY === true,
  stdout: (line) => process.stdout.write(`${line}\n`),
  traceByDefault: TEARLEADS_TRACE === "1",
};
const commandName = commandNameFromArgv(argv);
const longRunningLabel =
  commandName === "backup" ||
  commandName === "restore-keepass" ||
  commandName === "restore-matrix-secrets" ||
  commandName === "seed-sync-refusals"
    ? commandName
    : undefined;
const exitCode =
  longRunningLabel || commandName === "seed" || commandName === "verify-seed"
    ? await runSeedCommandWithDeadline(
        (registerShutdown) => runCli(argv, { ...context, registerShutdown }),
        context.stderr,
        longRunningLabel ? { label: longRunningLabel } : {},
      )
    : await runCli(argv, context);
// SDK background work can hold timers after dispose; the command is done.
process.exit(exitCode);
