# @tearleads/keepass

Reads a KeePass 2 database (`.kdbx`, as written by KeePassXC, KeePassX 2, and
KeePass) into plain records: a tree of groups and their entries, with every
protected value decrypted to a string. The
[CLI](../cli/keepass.md#restore-a-keepass-database)'s `restore-keepass` command
uses it to restore a database into Tearleads as folders of passcodes, and
[`export-keepass`](../cli/keepass.md#export-a-keepass-database) uses
`writeKeepassDatabase` to write one back out.

```ts
import { readKeepassDatabase } from "@tearleads/keepass";

const database = await readKeepassDatabase(bytes, { password, keyFile });
database.root.groups; // child groups, recursively
database.root.entries; // title, username, password, url, notes, ...
```

It wraps [kdbxweb](https://github.com/keeweb/kdbxweb) and supplies kdbxweb's
Argon2 through [hash-wasm](https://github.com/Daninet/hash-wasm), so it opens
KDBX 3.1 (AES-KDF) and KDBX 4 (Argon2d, Argon2id, or AES-KDF) databases
encrypted with AES or ChaCha20. Twofish-encrypted databases and KeePass 1.x
`.kdb` files are not supported.

- The recycle bin and everything in it are left out and counted in `skipped`.
- Standard fields become `title`, `username`, `password`, `url`, and `notes`;
  every other string field is a `customFields` entry that keeps KeePass's
  protect-in-memory flag. Attachments are listed by name and size.
- A blank password is tried first as no password, then as an explicitly empty
  one, the order KeePassXC uses; a key file alone is accepted.
- A file cut off or damaged reads as `corrupt`, though one cut off inside the
  encrypted payload can only be reported as `wrong-key`.
- Failures are [`KeepassReadError`](src/readKeepassDatabase.ts)s with a `code`
  (`wrong-key`, `not-kdbx`, `unsupported`, `corrupt`, `too-large`,
  `no-credentials`) and a message meant for the person running the import.

## Writing a database

```ts
import { type KeepassOutputEntry, writeKeepassDatabase } from "@tearleads/keepass";

const bank: KeepassOutputEntry = {
  title: "Bank",
  username: "root",
  password: "rootpw",
  url: "https://bank.example.com",
  notes: "",
  tags: [],
  expiresAt: null, // or an ISO 8601 instant
  createdAt: null, // the time of writing
  customFields: [{ name: "PIN", value: "4321", protected: true }],
};
const bytes = await writeKeepassDatabase(
  { name: "Family Vault", entries: [bank], groups: [] },
  { name: "Family Vault", password },
);
```

- It writes KDBX 4 with AES-256 under an Argon2id key at
  [`KEEPASS_WRITE_KDF`](src/writeKeepassDatabase.ts) (64 MiB, KeePassXC's
  default, and 10 passes); kdbxweb's own default, 1 MiB and 2 passes, is far
  weaker. A blank password is refused.
- A group or entry keeps the KeePass UUID (`id`) it names, so KeePass can
  merge the file into the database it came from; one that is not a UUID, or
  that an earlier group or entry kept, gets a new one.
- The password is protected in memory, as KeePass protects it by default, and
  each custom field keeps its own flag. A custom field named like a standard
  field (`Title`, `UserName`, `Password`, `URL`, `Notes`), like an earlier
  custom field, or not at all is renamed `Password (2)`, `Untitled attribute`,
  and so on, since KeePass keys an entry's fields by name.
- Every entry is stamped as modified when written, so a merge into an older
  copy keeps it and moves the older version to the entry's history, and as
  moved at its `createdAt`, so the merge leaves it in the group it has.
- It has no recycle bin, so merging it into a database adds no second one;
  KeePass makes one when an entry is first deleted.

The package depends on no other workspace package (the `keepass-stays-leaf`
architecture rule), so it can be reused or removed on its own.

## Tests

```sh
bun run --cwd packages/keepass test
```

The writer's tests read what they write back through the reader. One fixture
is a database written by KeePassXC 2.7.4, embedded as base64 in
`src/keepassxcFixture.testUtils.ts`; the KDBX 4 cases are generated with
kdbxweb, and the Argon2 adapter is checked against tags computed with
`@noble/hashes`. KeePassXC's command line writes only KDBX 3.1 with AES-KDF,
so there is no KeePassXC-written Argon2 fixture; kdbxweb hands the adapter
memory in KiB, the unit those tags are computed with.

Other packages' tests build databases with the `@tearleads/keepass/test-database`
entry point: [`createKeepassTestDatabase`](src/keepassTestDatabase.ts) writes a
KDBX 4 Argon2d database from a tree of groups and entries (deleting one so the
recycle bin is not empty), and
[`createKeepassTestKeyFile`](src/keepassTestDatabase.ts) makes a key file for
it. Production code must not import it.
