import { parseArgs } from "node:util";
import type { CliContext, CommandInput, StorageAction } from "./cliContext";
import { login, logout, register, whoami } from "./commands/account";
import { listFolders, listOrganizations } from "./commands/browse";
import { listIdentities, switchIdentity } from "./commands/identities";
import { storage } from "./commands/storage";
import { normalizeIdentityLabel } from "./identityIndex";
import { printable } from "./printable";
import { isTargetName } from "./targets";
import { createTracer } from "./trace";
import { usage } from "./usage";

export { usage } from "./usage";

const commands = {
  identities: listIdentities,
  login,
  logout,
  ls: listFolders,
  orgs: listOrganizations,
  register,
  "restore-keepass": async (input) =>
    (await import("./commands/restoreKeepass")).restoreKeepass(input),
  "restore-matrix-secrets": async (input) =>
    (await import("./commands/restoreMatrixSecrets")).restoreMatrixSecrets(
      input,
    ),
  seed: async (input) => (await import("./commands/seed")).seed(input),
  storage,
  switch: switchIdentity,
  "verify-seed": async (input) =>
    (await import("./commands/verifySeed")).verifySeed(input),
  whoami,
} satisfies Record<string, (input: CommandInput) => Promise<void>>;

function isCommandName(value: string): value is keyof typeof commands {
  return Object.hasOwn(commands, value);
}

function parse(argv: readonly string[]) {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      "accept-terms": { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      "api-url": { type: "string" },
      env: { type: "string" },
      ephemeral: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      identity: { type: "string" },
      "key-file": { type: "string" },
      "key-stdin": { type: "boolean", default: false },
      label: { type: "string" },
      name: { type: "string" },
      org: { type: "string" },
      roster: { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
    },
    strict: true,
  });
  return { positionals, values };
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
    return parse(argv).positionals[0];
  } catch {
    return undefined;
  }
}

// The commands that make a restore folder, which --name names.
const RESTORE_COMMANDS: ReadonlySet<string> = new Set([
  "restore-keepass",
  "restore-matrix-secrets",
]);

// Commands that manage saved identities or local storage never sign in with a
// one-time key.
const NO_KEY_STDIN_COMMANDS: ReadonlySet<string> = new Set([
  "identities",
  "login",
  "logout",
  "storage",
  "switch",
]);

// Commands that do not accept `--identity <id>` as a selector flag.
const NO_IDENTITY_FLAG_COMMANDS: ReadonlySet<string> = new Set([
  "identities",
  "login",
  "register",
  "storage",
  "switch",
]);

// Commands that save an identity and can name it with `--label`.
const LABEL_COMMANDS: ReadonlySet<string> = new Set(["login", "register"]);

// These never open a store, so there is nothing for --ephemeral to turn off.
const NO_LOCAL_DATA_COMMANDS: ReadonlySet<string> = new Set([
  "identities",
  "login",
  "logout",
  "register",
  "storage",
  "switch",
  "verify-seed",
]);

// Plain http would send the session token unencrypted anywhere else.
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "[::1]",
  "localhost",
]);

type ParsedValues = ReturnType<typeof parse>["values"];

type CommandOperands = Pick<
  CommandInput,
  "identity" | "keepass" | "matrixSecrets" | "storageAction"
>;

function misappliedLogoutFlag(
  values: ParsedValues,
  operands: CommandOperands,
): string | null {
  if (
    values.all &&
    (operands.identity !== undefined || values.identity !== undefined)
  ) {
    return "Use either an identity or --all with logout.";
  }
  if (operands.identity !== undefined && values.identity !== undefined) {
    return "Pass the identity to logout either as an argument or with --identity, not both.";
  }
  return null;
}

/** Identity- and logout-flag conflicts, or null. */
function misappliedIdentityFlag(
  commandName: string,
  values: ParsedValues,
  operands: CommandOperands,
): string | null {
  if (values.all && commandName !== "logout") {
    return "--all applies to logout.";
  }
  if (values.label !== undefined) {
    if (!LABEL_COMMANDS.has(commandName)) {
      return "--label applies to login and register.";
    }
    if (values["key-stdin"]) {
      return "--label cannot be used with --key-stdin.";
    }
  }
  if (values.identity !== undefined) {
    if (NO_IDENTITY_FLAG_COMMANDS.has(commandName)) {
      return "--identity applies to commands that use a saved identity (not login, register, identities, switch, or storage).";
    }
    if (values["key-stdin"]) {
      return "Use either --identity or --key-stdin.";
    }
  }
  return commandName === "logout"
    ? misappliedLogoutFlag(values, operands)
    : null;
}

/** A flag given to a command it does not apply to, or null. */
function misappliedFlag(
  commandName: string,
  values: ParsedValues,
  operands: CommandOperands,
): string | null {
  if (values.roster && commandName !== "seed") {
    return "--roster applies to seed.";
  }
  const createsAccounts =
    commandName === "register" || (commandName === "seed" && values.roster);
  if (values["accept-terms"] && !createsAccounts) {
    return "--accept-terms applies to register and seed --roster.";
  }
  if (values["key-stdin"] && NO_KEY_STDIN_COMMANDS.has(commandName)) {
    return "--key-stdin applies to commands that sign in, not login, logout, identities, switch, or storage.";
  }
  if (values.ephemeral && NO_LOCAL_DATA_COMMANDS.has(commandName)) {
    return "--ephemeral applies to commands that keep local data: whoami, orgs, ls, seed, and the restore commands.";
  }
  if (values["key-file"] !== undefined && commandName !== "restore-keepass") {
    return "--key-file applies to restore-keepass.";
  }
  if (values.name !== undefined && !RESTORE_COMMANDS.has(commandName)) {
    return "--name applies to restore-keepass and restore-matrix-secrets.";
  }
  return misappliedIdentityFlag(commandName, values, operands);
}

const STORAGE_ACTIONS: readonly StorageAction[] = ["path", "status", "clear"];

function isStorageAction(value: string | undefined): value is StorageAction {
  return STORAGE_ACTIONS.some((action) => action === value);
}

// What each restore command's one operand is, for its usage errors.
const RESTORE_OPERANDS: Readonly<Record<string, string>> = {
  "restore-keepass": ".kdbx file",
  "restore-matrix-secrets": "matrix-secrets folder",
};

function identityOperands(
  commandName: "logout" | "switch",
  operands: readonly string[],
): CommandOperands | string {
  const [identity, ...extra] = operands;
  if (identity === undefined) {
    return commandName === "switch"
      ? "switch needs an identity (fingerprint prefix or label)."
      : {};
  }
  if (extra.length > 0) {
    return commandName === "switch"
      ? "switch takes one identity; quote a label that has spaces."
      : "logout takes at most one identity; quote a label that has spaces.";
  }
  const trimmed = identity.trim();
  return trimmed.length === 0
    ? `${commandName} needs a non-empty identity.`
    : { identity: trimmed };
}

function restoreOperands(
  commandName: string,
  operand: string,
  operands: readonly string[],
  values: ParsedValues,
): CommandOperands | string {
  const [path, ...rest] = operands;
  if (path === undefined) {
    return `${commandName} needs the ${operand} to restore.`;
  }
  if (rest.length > 0) {
    return `${commandName} takes one ${operand}; quote a path that has spaces.`;
  }
  const folderName = values.name;
  return commandName === "restore-keepass"
    ? { keepass: { file: path, folderName, keyFile: values["key-file"] } }
    : { matrixSecrets: { directory: path, folderName } };
}

/** The command's operands, or the usage error they make. */
function commandOperands(
  commandName: string,
  operands: readonly string[],
  values: ParsedValues,
): CommandOperands | string {
  if (commandName === "storage") {
    const [action, ...extra] = operands;
    return isStorageAction(action) && extra.length === 0
      ? { storageAction: action }
      : `storage takes one of ${STORAGE_ACTIONS.join(", ")}.`;
  }
  if (commandName === "switch" || commandName === "logout") {
    return identityOperands(commandName, operands);
  }
  const operand = RESTORE_OPERANDS[commandName];
  if (operand !== undefined) {
    return restoreOperands(commandName, operand, operands, values);
  }
  return operands.length > 0
    ? `Unknown command: ${[commandName, ...operands].join(" ")}`
    : {};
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

function isAllowedApiOrigin(parsed: URL): boolean {
  const protocolOk =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname));
  return (
    protocolOk &&
    parsed.pathname === "/" &&
    !parsed.search &&
    !parsed.hash &&
    !parsed.username &&
    !parsed.password
  );
}

function parseApiUrl(
  values: ParsedValues,
): { readonly apiUrl?: string } | string {
  const apiUrl = values["api-url"];
  if (apiUrl === undefined) return {};
  if (values.env !== undefined) return "Use either --env or --api-url.";
  if (!values["key-stdin"]) return "--api-url needs --key-stdin.";
  const parsed = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (!parsed || !isAllowedApiOrigin(parsed)) {
    return `--api-url ${apiUrl} is not an https origin, or an http origin on a loopback host such as http://127.0.0.1:3001.`;
  }
  return { apiUrl: parsed.origin };
}

function parseLabelOption(
  raw: string | undefined,
): { readonly label?: string } | string {
  if (raw === undefined) return {};
  try {
    return { label: normalizeIdentityLabel(raw) };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The command's validated options, or the usage error that stops it early. */
function commandOptions(
  commandName: string,
  values: ParsedValues,
  operands: CommandOperands,
): Pick<CommandInput, "apiUrl" | "identity" | "label" | "target"> | string {
  const target = values.env ?? "production";
  if (!isTargetName(target)) {
    return `Unknown --env ${target}; use production, staging, or development.`;
  }
  const misapplied = misappliedFlag(commandName, values, operands);
  if (misapplied !== null) return misapplied;
  const label = parseLabelOption(values.label);
  if (typeof label === "string") return label;
  const identity = values.identity?.trim();
  if (values.identity !== undefined && !identity) {
    return "--identity cannot be empty.";
  }
  const apiUrl = parseApiUrl(values);
  if (typeof apiUrl === "string") return apiUrl;
  return { ...apiUrl, ...label, identity, target };
}

/** Runs one command and returns the process exit code. */
export async function runCli(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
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
