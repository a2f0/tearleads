# KeePass restore and export

The CLI moves a KeePass database into a Tearleads account and back out again.
Both commands sign in like the rest of the [CLI](README.md).

## Restore a KeePass database

`restore-keepass` copies a KeePass 2 database (`.kdbx`, as written by
KeePassXC, KeePassX 2, or KeePass) into the signed-in account:

```sh
bun run tearleads restore-keepass ~/Passwords.kdbx --env staging
bun run tearleads restore-keepass vault.kdbx --name "Family Vault" --key-file vault.keyx
```

`scripts/dev/restoreKeepass.sh <dev|staging|prod> <file.kdbx> [options]` runs
the install, build, and traced restore in one step. By default it uses
[`--key-stdin`](README.md#one-time-keys) as
`scripts/dev/seedFromContinuity.sh` does for `seed`, so nothing is saved in
the Keychain or keyring; pass `--identity <id>`
to use a saved identity instead. It passes `--name`, `--key-file`, and
`--identity` through and resolves relative paths from the directory you run it
in. Without `--identity`, run it from a terminal: it prompts for the recovery
key and then the master password, so it cannot take them from piped stdin.

`restore-keepass` reads the master password without echo (or from piped stdin)
and decrypts the file on this machine before it signs in, so a wrong password
fails without opening a session. It then creates one new folder under your root:
the database's root group. It is named after `--name`, else the database's name,
else the file's; when a folder beside it already has that name, the new one
becomes `Vault (2)`, `Vault (3)`, and so on. Each group becomes a child folder,
and each entry a **passcode** document: title, username, password, URL, notes,
tags, expiry date, KeePassXC's TOTP link, and every other string field as an
additional attribute that keeps KeePass's protected (masked) flag. The app shows
a passcode like KeePassX's entry view, with the password masked behind a
visibility toggle.

Every run makes a new folder; it never merges into an earlier restore. If a
run stops partway, delete its folder and run the command again. The report
counts what was left out: the recycle bin and its contents, attachments (not
imported yet), and entry history. Reading is done by
[`@tearleads/keepass`](../keepass/README.md), which supports KDBX 3.1 and 4
with AES or ChaCha20, but not Twofish or KeePass 1.x `.kdb` files.

Like `seed`, it writes only to your personal organization, has a 65-minute
limit, and revokes its session when interrupted. It signs in with the key
`login` saved, or with [`--key-stdin`](README.md#one-time-keys) a key typed at the
terminal. `--trace` names passcodes by position, never by title or URL, but
SDK log lines in it can include folder names, which are the database's group
names; see [Tracing](README.md#tracing).

## Export a KeePass database

`export-keepass` is the way back: it writes a folder of the signed-in account,
as it stands now, edits included, to a new KeePass database that KeePassXC,
KeePassX 2, and KeePass open:

```sh
bun run tearleads export-keepass ~/"Family Vault.kdbx" --env staging
bun run tearleads export-keepass vault.kdbx --name "Family Vault (2)"
```

`scripts/dev/exportKeepass.sh <dev|staging|prod> <file.kdbx> [options]`
installs, builds, and exports in one step, with `--trace` and, unless
`--identity` is given, [`--key-stdin`](README.md#one-time-keys), as
`scripts/dev/restoreKeepass.sh` does; it takes the same `--name` and
`--identity`, and resolves a relative path from the directory you run it in.

The file must not exist yet, and its folder must: nothing is ever overwritten,
and that is checked before signing in. `--name` picks the folder to export: a
folder directly under your root with that name, or any folder of your personal
organization by its ID (the restore prints it, and `tearleads ls` lists them).
Without `--name` it is the folder named after the file without `.kdbx`, so
`export-keepass "Family Vault.kdbx"` reads back the folder `restore-keepass`
named after a database called Family Vault. It then asks, without echo, for the
new database's master password, twice on a terminal, before it signs in.

The folder becomes the root group, each folder beneath it a group, and each
**passcode** an entry: title, username, password, URL, notes, tags, KeePassXC's
TOTP link as its `otp` field, and each additional attribute as a string field
that keeps its protected (masked) flag. An attribute named like a standard
field, like an earlier attribute, or not at all gets a numbered name such as
`PIN (2)`. An expiry date becomes an expiry at that date's last second on this
machine, since the app treats a passcode as good through its expiry date. Any
other document, such as a `.env` file, is left out and counted, as are
passcodes' attachments.

Entries and groups keep the same KeePass IDs on every export: a passcode that
`restore-keepass` made keeps its original entry's, and any other passcode or
folder takes its own. So KeePassXC's **Merge from database** updates entries
rather than adding copies. Every entry is stamped as modified when it is
exported, so a merge keeps the exported version and moves the other to the
entry's history, and as moved when it was created, so a merge leaves each
entry in the group it already has. A later export merges into an earlier one
group for group. Merged back into the database it came from, an export updates
the restored entries in place and adds the passcodes typed into Tearleads, but
also adds an empty copy of each group: a restore does not keep KeePass group
IDs, so the export's groups match none of the original's.

It reads every passcode before it writes anything, and writes nothing when one
cannot be written: an expiry date the app flags as not a `YYYY-MM-DD` date, or
an attribute marked protected with anything but `true` or blank, which the
export will not guess at. Each is listed by path, to fix in the app. The file
is KDBX 4, encrypted with AES-256 under an Argon2id key (64 MiB, 10 passes),
and written `0600`. Writing is done by
[`@tearleads/keepass`](../keepass/README.md).

What the restore left out does not come back: the recycle bin, attachments,
and entry history. Like `export-matrix-secrets`, it reads only, opening each
document to pull and never to push, and always starts from an empty database
in memory (see [local data](README.md#local-data)). Like `restore-keepass`, it
has a 65-minute limit and revokes its session when interrupted.
