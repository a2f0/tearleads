import {
  Consts,
  Int64,
  KdbxCredentials,
  Kdbx as KdbxDatabase,
  type KdbxGroup,
  KdbxUuid,
  ProtectedValue,
  VarDictionary,
} from "kdbxweb";
import { installArgon2 } from "./argon2";
import type {
  KeepassCustomField,
  KeepassOutputEntry,
  KeepassOutputGroup,
} from "./keepassModel";

/**
 * The key derivation a written database uses: Argon2id with KeePassXC's
 * default 64 MiB, and enough passes that guessing a password is slow.
 * kdbxweb's own default (1 MiB, 2 passes) is far weaker.
 */
export const KEEPASS_WRITE_KDF = {
  iterations: 10,
  memoryBytes: 64 * 1024 * 1024,
  parallelism: 2,
} as const;

const STANDARD_FIELDS: readonly string[] = [
  "Title",
  "UserName",
  "Password",
  "URL",
  "Notes",
];
const UNNAMED_FIELD = "Untitled attribute";

function setStrongKdf(database: KdbxDatabase): void {
  database.setVersion(4);
  database.setKdf(Consts.KdfId.Argon2id);
  const parameters = database.header.kdfParameters;
  if (!parameters) throw new Error("kdbxweb set no Argon2 parameters.");
  const { ValueType } = VarDictionary;
  parameters.set(
    "M",
    ValueType.UInt64,
    Int64.from(KEEPASS_WRITE_KDF.memoryBytes),
  );
  parameters.set(
    "I",
    ValueType.UInt64,
    Int64.from(KEEPASS_WRITE_KDF.iterations),
  );
  parameters.set("P", ValueType.UInt32, KEEPASS_WRITE_KDF.parallelism);
}

/** The UUID asked for, if it is a UUID no other entry or group has. */
function keptUuid(
  id: string | undefined,
  used: ReadonlySet<string>,
): KdbxUuid | null {
  if (!id || used.has(id)) return null;
  try {
    const uuid = new KdbxUuid(id);
    // Only a canonical, non-empty UUID reads back as the one asked for.
    return uuid.id === id && !uuid.empty ? uuid : null;
  } catch {
    return null;
  }
}

/** A field name that is not blank and that no earlier field has. */
function uniqueFieldName(name: string, taken: Set<string>): string {
  const base = name.trim() ? name : UNNAMED_FIELD;
  let unique = base;
  for (let copy = 2; taken.has(unique); copy += 1) {
    unique = `${base} (${copy})`;
  }
  taken.add(unique);
  return unique;
}

function time(iso: string | null): Date | null {
  if (iso === null) return null;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date : null;
}

interface WriteState {
  readonly database: KdbxDatabase;
  /** Every UUID in the database so far, base64. */
  readonly used: Set<string>;
}

function addCustomFields(
  fields: Map<string, string | ProtectedValue>,
  customFields: readonly KeepassCustomField[],
): void {
  const taken = new Set(STANDARD_FIELDS);
  for (const field of customFields) {
    fields.set(
      uniqueFieldName(field.name, taken),
      field.protected ? ProtectedValue.fromString(field.value) : field.value,
    );
  }
}

function addEntry(
  { database, used }: WriteState,
  parent: KdbxGroup,
  spec: KeepassOutputEntry,
): void {
  const entry = database.createEntry(parent);
  entry.uuid = keptUuid(spec.id, used) ?? entry.uuid;
  used.add(entry.uuid.id);
  entry.fields.set("Title", spec.title);
  entry.fields.set("UserName", spec.username);
  // Protected in memory, as KeePass protects a password by default.
  entry.fields.set("Password", ProtectedValue.fromString(spec.password));
  entry.fields.set("URL", spec.url);
  entry.fields.set("Notes", spec.notes);
  addCustomFields(entry.fields, spec.customFields);
  entry.tags = [...spec.tags];
  const createdAt = time(spec.createdAt);
  if (createdAt) {
    entry.times.creationTime = createdAt;
    // KeePassXC moves an entry when merging a copy moved later than its own.
    entry.times.locationChanged = createdAt;
  }
  const expiresAt = time(spec.expiresAt);
  // Dropped, the expiry would leave an entry that never expires.
  if (spec.expiresAt !== null && !expiresAt) {
    throw new Error(
      `The entry "${spec.title}" expires at "${spec.expiresAt}", which is not a time.`,
    );
  }
  entry.times.expires = expiresAt !== null;
  if (expiresAt) entry.times.expiryTime = expiresAt;
}

function addGroup(
  state: WriteState,
  group: KdbxGroup,
  spec: KeepassOutputGroup,
): void {
  group.uuid = keptUuid(spec.id, state.used) ?? group.uuid;
  state.used.add(group.uuid.id);
  for (const entry of spec.entries) addEntry(state, group, entry);
  for (const child of spec.groups) {
    addGroup(state, state.database.createGroup(group, child.name), child);
  }
}

/**
 * Writes a KeePass 2 database (KDBX 4, AES-256, Argon2id) holding `root` as
 * its root group, encrypted with `password`, and returns the file's bytes.
 * Every entry is stamped as modified at the time of writing, so merging the
 * file into an older copy of the database keeps these versions and moves the
 * older ones to each entry's history, and as moved when it was created, so
 * the merge leaves each entry in its group. A custom field named like a
 * standard field, like an earlier custom field, or not at all gets a
 * numbered name.
 */
export async function writeKeepassDatabase(
  root: KeepassOutputGroup,
  { name, password }: { readonly name: string; readonly password: string },
): Promise<Uint8Array> {
  if (!password) throw new Error("A master password is required.");
  installArgon2();
  const credentials = new KdbxCredentials(
    ProtectedValue.fromString(password),
    null,
  );
  await credentials.ready;
  const database = KdbxDatabase.create(credentials, name);
  setStrongKdf(database);
  const top = database.getDefaultGroup();
  top.name = root.name;
  // kdbxweb makes an empty recycle bin, which a merge would add beside the
  // target's own. With none, KeePass makes one when something is deleted.
  top.groups = [];
  database.meta.recycleBinUuid = undefined;
  addGroup({ database, used: new Set() }, top, root);
  // kdbxweb points these at the root group's UUID, which may have changed.
  database.meta.lastSelectedGroup = top.uuid;
  database.meta.lastTopVisibleGroup = top.uuid;
  return new Uint8Array(await database.save());
}
