import { parseArgs } from "node:util";
import type { CommandInput, StorageAction } from "./cliContext";
import { normalizeIdentityLabel } from "./identityIndex";
import { isTargetName } from "./targets";

export function parseCliArgs(argv: readonly string[]) {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      "accept-terms": { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      "api-url": { type: "string" },
      env: { type: "string" },
      ephemeral: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      identity: { type: "string" },
      inspect: { type: "boolean", default: false },
      "key-file": { type: "string" },
      "key-stdin": { type: "boolean", default: false },
      label: { type: "string" },
      name: { type: "string" },
      "no-blobs": { type: "boolean", default: false },
      "no-password": { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      org: { type: "string" },
      roster: { type: "boolean", default: false },
      "skip-remote": { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
    },
    strict: true,
  });
  return { positionals, values };
}

export type ParsedValues = ReturnType<typeof parseCliArgs>["values"];

export type CommandOperands = Pick<
  CommandInput,
  | "backup"
  | "identity"
  | "keepass"
  | "keepassExport"
  | "localRestore"
  | "matrixSecrets"
  | "matrixSecretsExport"
  | "seedSyncRefusals"
  | "storageAction"
>;

// The commands --name applies to: it names the folder a restore makes, or
// picks the folder an export reads.
const NAME_COMMANDS: ReadonlySet<string> = new Set([
  "export-keepass",
  "export-matrix-secrets",
  "restore-keepass",
  "restore-matrix-secrets",
]);

// Commands that manage saved identities or local storage never sign in with a
// one-time key.
const NO_KEY_STDIN_COMMANDS: ReadonlySet<string> = new Set([
  "identities",
  "login",
  "logout",
  "restore",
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

// These never open a store (or require a persistent store), so --ephemeral
// cannot turn local storage off for them.
const NO_LOCAL_DATA_COMMANDS: ReadonlySet<string> = new Set([
  "identities",
  "login",
  "logout",
  "register",
  "restore",
  "export-keepass",
  "export-matrix-secrets",
  "seed-sync-refusals",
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

const STORAGE_ACTIONS: readonly StorageAction[] = ["path", "status", "clear"];

// What each import-restore command's one operand is, for its usage errors.
const RESTORE_OPERANDS: Readonly<Record<string, string>> = {
  "restore-keepass": ".kdbx file",
  "restore-matrix-secrets": "matrix-secrets folder",
};

// What each export command's one operand is, for its usage errors.
const EXPORT_OPERANDS: Readonly<Record<string, string>> = {
  "export-keepass": ".kdbx file",
  "export-matrix-secrets": "folder",
};

function isStorageAction(value: string | undefined): value is StorageAction {
  return STORAGE_ACTIONS.some((action) => action === value);
}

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

function misappliedOfflineFlag(values: ParsedValues): string | null {
  if (!values.offline) return null;
  if (values.ephemeral) return "--offline cannot be combined with --ephemeral.";
  if (values["key-stdin"]) {
    return "--offline cannot be combined with --key-stdin.";
  }
  if (values["api-url"] !== undefined) {
    return "--offline cannot be combined with --api-url.";
  }
  if (values.org !== undefined) {
    return "--offline cannot be combined with --org.";
  }
  return null;
}

function misappliedInspectFlag(values: ParsedValues): string | null {
  if (!values.inspect) return null;
  if (values.force) return "--inspect cannot be combined with --force.";
  if (values.identity !== undefined) {
    return "--inspect cannot be combined with --identity.";
  }
  return null;
}

function misappliedBackupRestoreFlag(
  commandName: string,
  values: ParsedValues,
): string | null {
  if ((values.offline || values["no-blobs"]) && commandName !== "backup") {
    return "--offline and --no-blobs apply to backup.";
  }
  if (
    values["no-password"] &&
    commandName !== "backup" &&
    commandName !== "seed-sync-refusals"
  ) {
    return "--no-password applies to backup and seed-sync-refusals.";
  }
  if (values.inspect && commandName !== "restore") {
    return "--inspect applies to restore.";
  }
  if (
    values.force &&
    commandName !== "backup" &&
    commandName !== "restore" &&
    commandName !== "seed-sync-refusals"
  ) {
    return "--force applies to backup, restore, and seed-sync-refusals.";
  }
  if (values["skip-remote"] && commandName !== "seed-sync-refusals") {
    return "--skip-remote applies to seed-sync-refusals.";
  }
  if (commandName === "restore" && values.org !== undefined) {
    return "--org does not apply to restore.";
  }
  return misappliedOfflineFlag(values) ?? misappliedInspectFlag(values);
}

function misappliedTermsFlag(
  commandName: string,
  values: ParsedValues,
): string | null {
  if (!values["accept-terms"]) return null;
  if (commandName === "seed-sync-refusals" && values["skip-remote"]) {
    return "--accept-terms cannot be combined with --skip-remote.";
  }
  const createsAccounts =
    commandName === "register" ||
    (commandName === "seed" && values.roster) ||
    commandName === "seed-sync-refusals";
  return createsAccounts
    ? null
    : "--accept-terms applies to register, seed --roster, and seed-sync-refusals.";
}

/** A flag given to a command it does not apply to, or null. */
function misappliedFlag(
  commandName: string,
  values: ParsedValues,
  operands: CommandOperands,
): string | null {
  const backupError = misappliedBackupRestoreFlag(commandName, values);
  if (backupError !== null) return backupError;
  if (values.roster && commandName !== "seed") {
    return "--roster applies to seed.";
  }
  const termsError = misappliedTermsFlag(commandName, values);
  if (termsError !== null) return termsError;
  if (values["key-stdin"] && NO_KEY_STDIN_COMMANDS.has(commandName)) {
    return "--key-stdin applies to commands that sign in, not login, logout, identities, switch, restore, or storage.";
  }
  if (values.ephemeral && NO_LOCAL_DATA_COMMANDS.has(commandName)) {
    return "--ephemeral applies to commands that keep local data: whoami, orgs, ls, seed, backup, and the import restore commands.";
  }
  if (values["key-file"] !== undefined && commandName !== "restore-keepass") {
    return "--key-file applies to restore-keepass.";
  }
  if (values.name !== undefined && !NAME_COMMANDS.has(commandName)) {
    return "--name applies to restore-keepass, restore-matrix-secrets, export-keepass, and export-matrix-secrets.";
  }
  return misappliedIdentityFlag(commandName, values, operands);
}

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

function exportOperands(
  commandName: string,
  operand: string,
  operands: readonly string[],
  values: ParsedValues,
): CommandOperands | string {
  const [path, ...rest] = operands;
  if (path === undefined) {
    return `${commandName} needs the ${operand} to export into.`;
  }
  // An empty argument, such as an unset variable, would name the current
  // directory.
  if (path.length === 0) {
    return `${commandName} needs the ${operand} to export into; got an empty path.`;
  }
  if (rest.length > 0) {
    return `${commandName} takes one ${operand}; quote a path that has spaces.`;
  }
  const folderName = values.name;
  return commandName === "export-keepass"
    ? { keepassExport: { file: path, folderName } }
    : { matrixSecretsExport: { directory: path, folderName } };
}

function backupOperands(
  operands: readonly string[],
  values: ParsedValues,
): CommandOperands | string {
  const [outputPath, ...extra] = operands;
  if (extra.length > 0) {
    return "backup takes at most one output file or directory; quote a path that has spaces.";
  }
  return {
    backup: {
      force: values.force,
      noBlobs: values["no-blobs"],
      noPassword: values["no-password"],
      offline: values.offline,
      outputPath,
    },
  };
}

function seedSyncRefusalsOperands(
  operands: readonly string[],
  values: ParsedValues,
): CommandOperands | string {
  const [outputPath, ...extra] = operands;
  if (extra.length > 0) {
    return "seed-sync-refusals takes at most one output file or directory; quote a path that has spaces.";
  }
  return {
    seedSyncRefusals: {
      force: values.force,
      noPassword: values["no-password"],
      outputPath,
      skipRemote: values["skip-remote"],
    },
  };
}

function localRestoreOperands(
  operands: readonly string[],
  values: ParsedValues,
): CommandOperands | string {
  const [file, ...extra] = operands;
  if (file === undefined) {
    return "restore needs the .tbu backup file to restore.";
  }
  if (extra.length > 0) {
    return "restore takes one .tbu backup file; quote a path that has spaces.";
  }
  return {
    localRestore: {
      file,
      force: values.force,
      inspect: values.inspect,
    },
  };
}

/** The command's operands, or the usage error they make. */
export function commandOperands(
  commandName: string,
  operands: readonly string[],
  values: ParsedValues,
): CommandOperands | string {
  if (commandName === "backup") {
    return backupOperands(operands, values);
  }
  if (commandName === "seed-sync-refusals") {
    return seedSyncRefusalsOperands(operands, values);
  }
  if (commandName === "restore") {
    return localRestoreOperands(operands, values);
  }
  const exported = EXPORT_OPERANDS[commandName];
  if (exported !== undefined) {
    return exportOperands(commandName, exported, operands, values);
  }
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
export function commandOptions(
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
