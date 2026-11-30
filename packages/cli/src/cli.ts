import { parseArgs } from "node:util";
import type { CliContext, CommandInput, StorageAction } from "./cliContext";
import { login, logout, register, whoami } from "./commands/account";
import { listFolders, listOrganizations } from "./commands/browse";
import { storage } from "./commands/storage";
import { printable } from "./printable";
import { isTargetName } from "./targets";
import { createTracer } from "./trace";

export const usage = `Usage: tearleads <command> [--env production|staging|development] [--org <id>] [--trace]
       tearleads <command> --ephemeral
       tearleads <command> --key-stdin [--api-url <origin>]
       tearleads register|seed --roster [--accept-terms]
       tearleads restore-keepass <file.kdbx> [--name <folder>] [--key-file <path>]
       tearleads restore-matrix-secrets <directory> [--name <folder>]
       tearleads storage path|status|clear [--env <target>]

Commands:
  login    Save a recovery key (seed phrase) for the target in the macOS
           Keychain or the Linux desktop keyring. Reads it from the terminal
           without echo, or from piped stdin.
  register Create the account for a recovery key, as a new app install does,
           then save the key like login. An existing account is left as is.
  logout   Remove the target's saved recovery key and its local data.
  whoami   Show the signed-in user, signing fingerprint, and organization.
  orgs     List the organizations you belong to.
  seed     Sync the Continuity screenshot dataset to your personal organization.
  verify-seed  Check the original fixture contents and bytes from a fresh session.
  ls       List the folders of your organization, or of --org <id>.
  restore-keepass  Restore a KeePass (.kdbx) database into a new folder under
           your root: one folder per group, one passcode per entry.
  restore-matrix-secrets  Restore a matrix-secrets folder into a new folder
           under your root: one folder per directory, one .env file per .env
           file, and one passcode per other file.
  storage  Show where the target's local data is kept (path), what is there
           (status), or remove it and keep the recovery key (clear).

--env defaults to production; development is the local API at
http://localhost:3001. Every command that reads or writes an account signs
in and revokes its session before exiting.

whoami, orgs, ls, seed, and the restore commands keep the account's data in
an encrypted local store between runs, so a later run pulls only what
changed. --ephemeral makes one of them start from an empty database in
memory instead and leave nothing behind, as verify-seed and any command with
--key-stdin or --api-url always do. storage shows and clears the store.

--key-stdin reads a one-time recovery key for any command but login, logout,
and storage, from the terminal without echo or from piped stdin, and keeps it
out of the Keychain or keyring. restore-keepass also reads the master password,
so with --key-stdin it needs a terminal to ask for both.

Creating an account means agreeing to the Tearleads Privacy Policy and Terms of
Service. register, and seed --roster for each member account it creates, print
both documents' addresses and ask you to type yes. --accept-terms agrees
without asking, as it must when no terminal can ask (for example with
--key-stdin).

--api-url <origin> uses that API instead of an --env target, such as a local
test API. It needs --key-stdin, so no target's saved key is sent to it, and
plain http only for a loopback host.

seed --roster also gives each member of the dataset's groups (today a Family
group) an account derived from yours, adds them to your organization's roster,
and then to the group. Each member takes a seat on a billed organization.

restore-keepass decrypts the database on this machine first, reading the
master password without echo (or from piped stdin). --name names the new
folder (default: the database's name); --key-file adds a key file. Every run
makes a new folder; the recycle bin, attachments, and history are left out.

restore-matrix-secrets reads the folder on this machine first. --name names
the new folder (default: the directory's name). Comments in .env files, hidden
entries, symbolic links, and files over 1 MiB are left out; every run makes a
new folder.

--trace (or TEARLEADS_TRACE=1) prints timestamped progress to stderr: each
step, API request, and sync lane run with its duration, then a summary of
where the time went.`;

const commands = {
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
      "api-url": { type: "string" },
      env: { type: "string" },
      ephemeral: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      "key-file": { type: "string" },
      name: { type: "string" },
      org: { type: "string" },
      "key-stdin": { type: "boolean", default: false },
      roster: { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
    },
    strict: true,
  });
  return { positionals, values };
}

// The commands that make a restore folder, which --name names.
const RESTORE_COMMANDS: ReadonlySet<string> = new Set([
  "restore-keepass",
  "restore-matrix-secrets",
]);

// login saves the key, logout removes it, and storage never signs in; every
// other command can sign in with a one-time key instead of the saved one.
const SAVED_KEY_COMMANDS: ReadonlySet<string> = new Set([
  "login",
  "logout",
  "storage",
]);

// These never open a store, so there is nothing for --ephemeral to turn off.
const NO_LOCAL_DATA_COMMANDS: ReadonlySet<string> = new Set([
  "login",
  "logout",
  "register",
  "storage",
  "verify-seed",
]);

// Plain http would send the session token unencrypted anywhere else.
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "[::1]",
  "localhost",
]);

type ParsedValues = ReturnType<typeof parse>["values"];

/** A flag given to a command it does not apply to, or null. */
function misappliedFlag(
  commandName: string,
  values: ParsedValues,
): string | null {
  if (values.roster && commandName !== "seed") {
    return "--roster applies to seed.";
  }
  // Only these create accounts, which is what the terms govern.
  const createsAccounts =
    commandName === "register" || (commandName === "seed" && values.roster);
  if (values["accept-terms"] && !createsAccounts) {
    return "--accept-terms applies to register and seed --roster.";
  }
  if (values["key-stdin"] && SAVED_KEY_COMMANDS.has(commandName)) {
    return "--key-stdin applies to every command but login, logout, and storage.";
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
  return null;
}

type CommandOperands = Pick<
  CommandInput,
  "keepass" | "matrixSecrets" | "storageAction"
>;

const STORAGE_ACTIONS: readonly StorageAction[] = ["path", "status", "clear"];

function isStorageAction(value: string | undefined): value is StorageAction {
  return STORAGE_ACTIONS.some((action) => action === value);
}

// What each restore command's one operand is, for its usage errors.
const RESTORE_OPERANDS: Readonly<Record<string, string>> = {
  "restore-keepass": ".kdbx file",
  "restore-matrix-secrets": "matrix-secrets folder",
};

/**
 * The command's operands, or the usage error they make: each restore command
 * takes the one file or folder it restores, and no other command takes any.
 */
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
  const operand = RESTORE_OPERANDS[commandName];
  if (operand === undefined) {
    return operands.length > 0
      ? `Unknown command: ${[commandName, ...operands].join(" ")}`
      : {};
  }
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

/** The command's API, or the usage error that stops it before any request. */
function commandOptions(
  commandName: string,
  values: ParsedValues,
): Pick<CommandInput, "apiUrl" | "target"> | string {
  const target = values.env ?? "production";
  if (!isTargetName(target)) {
    return `Unknown --env ${target}; use production, staging, or development.`;
  }
  const misapplied = misappliedFlag(commandName, values);
  if (misapplied !== null) return misapplied;
  const apiUrl = values["api-url"];
  if (apiUrl === undefined) return { target };
  if (values.env !== undefined) return "Use either --env or --api-url.";
  if (!values["key-stdin"]) return "--api-url needs --key-stdin.";
  const parsed = URL.canParse(apiUrl) ? new URL(apiUrl) : null;
  if (
    !parsed ||
    !(
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
    ) ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    return `--api-url ${apiUrl} is not an https origin, or an http origin on a loopback host such as http://127.0.0.1:3001.`;
  }
  return { apiUrl: parsed.origin, target };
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
  const options = commandOptions(command.name, values);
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
      keyFromStdin: values["key-stdin"],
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
