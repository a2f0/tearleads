import { runCli } from "./cli";
import type { CliContext } from "./cliContext";
import { readLine, readPassword, readSecret } from "./prompt";
import { createKeychainRecoveryKeyStore } from "./recoveryKeyStore";
import { createSecretServiceRecoveryKeyStore } from "./secretServiceRecoveryKeyStore";
import { runSeedCommandWithDeadline } from "./seedCommandLifetime";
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
const context: CliContext = {
  apiBaseUrl: (target) => targets[target],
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
const restoring = ["restore-keepass", "restore-matrix-secrets"].find((name) =>
  argv.includes(name),
);
const exitCode =
  restoring || argv.includes("seed") || argv.includes("verify-seed")
    ? await runSeedCommandWithDeadline(
        (registerShutdown) => runCli(argv, { ...context, registerShutdown }),
        context.stderr,
        restoring ? { label: restoring } : {},
      )
    : await runCli(argv, context);
// SDK background work can hold timers after dispose; the command is done.
process.exit(exitCode);
