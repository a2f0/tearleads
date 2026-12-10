import { installNativeCoreTransport } from "@tearleads/core/native";
import type { CliContext, CommandInput } from "./cliContext";
import {
  type CommandOperands,
  commandOperands,
  commandOptions,
  type ParsedValues,
  parseCliArgs,
} from "./cliValidation";
import { login, logout, register, whoami } from "./commands/account";
import { listFolders, listOrganizations } from "./commands/browse";
import { listIdentities, switchIdentity } from "./commands/identities";
import { storage } from "./commands/storage";
import { printable } from "./printable";
import { createTracer } from "./trace";
import { usage } from "./usage";

export { usage } from "./usage";

const commands = {
  backup: async (input) => (await import("./commands/backup")).backup(input),
  "export-keepass": async (input) =>
    (await import("./commands/exportKeepass")).exportKeepass(input),
  "export-matrix-secrets": async (input) =>
    (await import("./commands/exportMatrixSecrets")).exportMatrixSecrets(input),
  identities: listIdentities,
  login,
  logout,
  ls: listFolders,
  orgs: listOrganizations,
  register,
  restore: async (input) => (await import("./commands/restore")).restore(input),
  "restore-keepass": async (input) =>
    (await import("./commands/restoreKeepass")).restoreKeepass(input),
  "restore-matrix-secrets": async (input) =>
    (await import("./commands/restoreMatrixSecrets")).restoreMatrixSecrets(
      input,
    ),
  seed: async (input) => (await import("./commands/seed")).seed(input),
  "seed-sync-refusals": async (input) =>
    (await import("./commands/seedSyncRefusals")).seedSyncRefusals(input),
  storage,
  switch: switchIdentity,
  "verify-seed": async (input) =>
    (await import("./commands/verifySeed")).verifySeed(input),
  whoami,
} satisfies Record<string, (input: CommandInput) => Promise<void>>;

function isCommandName(value: string): value is keyof typeof commands {
  return Object.hasOwn(commands, value);
}

/**
 * The command name from `argv` (first positional), or undefined when parsing
 * fails or no positional is given. Used by the CLI entrypoint so free-form
 * operands such as `--label seed` or `switch seed` never match a command.
 */
export function commandNameFromArgv(
  argv: readonly string[],
): string | undefined {
  try {
    return parseCliArgs(argv).positionals[0];
  } catch {
    return undefined;
  }
}

/** The named command and its operands, or the usage error they make. */
function resolveCommand(
  positionals: readonly string[],
  values: ParsedValues,
):
  | {
      readonly name: keyof typeof commands;
      readonly operands: CommandOperands;
    }
  | string {
  const [name = "", ...operands] = positionals;
  if (!isCommandName(name)) return `Unknown command: ${positionals.join(" ")}`;
  const resolved = commandOperands(name, operands, values);
  return typeof resolved === "string" ? resolved : { name, operands: resolved };
}

/** Runs one command and returns the process exit code. */
export async function runCli(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    context.stderr(error instanceof Error ? error.message : String(error));
    context.stderr(usage);
    return 2;
  }

  const { positionals, values } = parsed;
  const [commandName] = positionals;
  if (values.help || commandName === undefined || commandName === "help") {
    context.stdout(usage);
    return 0;
  }
  const command = resolveCommand(positionals, values);
  if (typeof command === "string") {
    context.stderr(command);
    context.stderr(usage);
    return 2;
  }
  const options = commandOptions(command.name, values, command.operands);
  if (typeof options === "string") {
    context.stderr(options);
    return 2;
  }
  const tracer = createTracer({
    enabled: values.trace || context.traceByDefault === true,
    write: (line) => context.stderr(line),
  });
  try {
    // Fail closed for every executed command (after --help / arg validation)
    // so CLI invocations never silently fall back to the inline WASM bundle on
    // a missing or ABI-mismatched native library.
    installNativeCoreTransport();
    await commands[command.name]({
      context,
      ...options,
      ...command.operands,
      acceptTerms: values["accept-terms"],
      ephemeral: values.ephemeral,
      identity: command.operands.identity ?? options.identity,
      keyFromStdin: values["key-stdin"],
      logoutAll: values.all,
      organizationId: values.org,
      roster: values.roster,
      tracer,
    });
    return 0;
  } catch (error) {
    context.stderr(
      printable(error instanceof Error ? error.message : String(error)),
    );
    return 1;
  } finally {
    tracer.summary();
  }
}
