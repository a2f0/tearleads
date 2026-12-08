# @tearleads/cli

The `tearleads` command line: a Tearleads client for the terminal, built on the
[client SDK](../client-sdk/README.md). It signs in to an existing account
with the account's recovery key and works on it like any other device.

It is workspace-only for now and runs from source with Bun on macOS or Linux.

## Quick start

From the repository root:

```sh
bun install                 # links the CLI's workspace dependencies
bun run build:runtime       # SQLite and the client SDK, which the CLI loads
bun run tearleads login     # paste the recovery key from Identity Manager
bun run tearleads whoami
bun run tearleads orgs
bun run tearleads ls
```

`login` reads the recovery key (seed phrase) without echoing it, or from
piped stdin, checks that it signs in, and saves it under
`com.tearleads.cli.recovery-key` (keyed per target and signing fingerprint),
with each target's saved-identity index and active pointer under
`com.tearleads.cli.identities`: in the macOS login Keychain, or on Linux in
the desktop keyring (GNOME Keyring, or another Secret Service). `logout`
removes the active (or named) identity's key and [local data](#local-data),
or every saved identity for the target with `--all`.

On Linux, the keyring is the one logging in to the desktop unlocks; Linux Mint,
Ubuntu, and other GNOME-based desktops include a Secret Service daemon. Run the
CLI from a terminal in that desktop session. Outside one, such as over SSH with
nobody logged in to the desktop, the keyring is locked or unreachable, and a
command that needs the saved key fails with the keyring's reason. To work
without a Keychain or keyring, skip `login` and pass
[`--key-stdin`](#one-time-keys) instead.

## Usage

```text
Usage: tearleads <command> [--env production|staging|development] [--identity <id>] [--org <id>] [--trace]
       tearleads <command> --ephemeral
       tearleads login [--label <label>] [--env <target>]
       tearleads register [--label <label>] [--accept-terms]
       tearleads identities [--env <target>]
       tearleads switch <identity> [--env <target>]
       tearleads logout [<identity> | --all] [--env <target>]

Commands:
  login      Save a recovery key (seed phrase) for the target in the macOS
             Keychain or the Linux desktop keyring and make it active.
  register   Create the account for a recovery key, then save it like login.
  identities List the target's saved identities and mark the active one.
  switch     Choose which saved identity is active for the target.
  logout     Remove the active (or named) saved identity's recovery key and
             local data, or every identity for the target with --all.
  whoami     Show the signed-in user, signing fingerprint, and organization.
  orgs       List the organizations you belong to.
  verify-seed  Read back the original fixture contents and attachment bytes.
  seed       Sync the Continuity screenshot dataset to your personal organization.
             With --roster, also seed its groups and their members.
  seed-sync-refusals  Seed live/local sync refusal fixtures into a .tbu archive.
  ls         List the folders of your organization, or of --org <id>.
  backup     Sync your account and export a streamed .tbu v19 backup archive.
  restore    Restore a .tbu v19 backup archive into the saved identity's local
             encrypted store, or inspect it with --inspect.
  restore-keepass  Restore a KeePass (.kdbx) database into a new folder under
             your root: one folder per group, one passcode per entry.
  restore-matrix-secrets  Restore a matrix-secrets folder into a new folder
             under your root: one folder per directory, one .env file per .env
             file, and one passcode per other file.
  storage    Show where the target's local data is kept (path), what is there
             (status), or remove it and keep the recovery keys (clear).
```

`--env` defaults to `production` (`https://api.tearleads.com`). `staging` is
`https://api-staging.tearleads.com`, and `development` is the local API
started by `scripts/dev/runApi.sh` (`http://localhost:3001`, the URL the app
uses in dev). Each target keeps its own saved identities and active pointer.

### Multiple identities

Each target can hold several saved identities at once, each filed under its
signing fingerprint. Logging in or registering saves the key and makes that
identity active for the target; pass `--label <name>` to attach a local label
(unique per target, case-insensitive). Re-logging in as an already saved
identity keeps its label unless `--label` replaces it.

```sh
bun run tearleads login --label work
bun run tearleads login --label personal
bun run tearleads identities
bun run tearleads whoami --identity work
bun run tearleads switch work
bun run tearleads logout personal
bun run tearleads logout --all
```

`switch <identity>`, `--identity <identity>`, and `logout <identity>` match
either an exact local label (case-insensitive) or a unique hex prefix of the
signing fingerprint. `--identity` overrides the active identity for one
command without changing which one is active. Removing the active identity
leaves no active identity selected until you `switch` or log in again, so
later commands never silently act on a different account. Keys saved by older
single-identity versions of the CLI are not migrated; run `tearleads login`
again, and `tearleads logout` or `logout --all` also clears any old key item.

`register` creates the account a recovery key derives, the way a new app
install does, then saves the key like `login`. Its organization is born with
the app's Trash folder, as an app install's is. An account that already exists
is left as it is.

Creating an account means agreeing to the Tearleads
[Privacy Policy](https://tearleads.com/privacy-policy/) and
[Terms of Service](https://tearleads.com/terms-of-service/). Before `register`,
or `seed --roster` for its member accounts, creates one, it prints both
documents' addresses and their effective date, then asks you to type `yes`; the
API records that revision and the time on the account. `--accept-terms` agrees
without asking, which is the only way to agree when no terminal can ask, such as
with `--key-stdin`. Nothing is asked when the account already exists.

### One-time keys

`--key-stdin` makes any command that signs in (not `login`, `logout`,
`identities`, `switch`, or `storage`) read a one-time recovery key, from the
terminal without echo or from piped stdin, instead of a saved identity. It
stays outside the saved set and cannot be combined with `--identity` or
`--label`. The key stays in memory for that command and is never saved, so
nothing touches the Keychain or keyring: use it over SSH, in a container, or
on a machine with no desktop session. `restore-keepass` also asks for the
master password, and piped stdin carries only one secret, so with `--key-stdin`
it needs a terminal to ask for both.

`--api-url <origin>` points a command at an API other than the named targets,
such as a test API on a random port; it requires `--key-stdin`, so no saved
key is ever sent there.
Plain `http` is accepted only for a loopback host.

```sh
bun run tearleads ls --env staging --key-stdin
printf '%s\n' "$RECOVERY_KEY" |
  bun run tearleads register --key-stdin --accept-terms --api-url http://127.0.0.1:32001
```

## Seed an account with Continuity

From the repository root, run the Quick start install and build steps,
then choose the environment where the account already exists.

```sh
bun run tearleads login --env staging
bun run tearleads seed --env staging
```

Paste the account's recovery key at the login prompt. For production, use
`--env production` on both commands; for a local API, `--env development`.
`scripts/dev/seedFromContinuity.sh <dev|staging|prod> [--identity <id>]` runs
the install, build, and traced `seed --roster --accept-terms` in one step. By
default it uses [`--key-stdin`](#one-time-keys) so it asks for the recovery
key and saves nothing in the Keychain or keyring; pass `--identity <id>` to
use a saved identity instead. See [Roster and groups](#roster-and-groups) for
the seats that costs.
`--accept-terms` agrees to the Privacy Policy and Terms of Service for each
member account the seed creates, without asking. Once the command
reports success, open the web app in that environment and sign in with the
same identity.
[Staging web app](https://app-staging.tearleads.com) ·
[Production web app](https://app.tearleads.com)

The command writes the pinned screenshot dataset into your personal
organization. Contacts and avatars appear in Contacts. Notes, photos, ID
documents, equipment with its avatar photo, passcodes, and health trackers
sync under your root folder, and each dataset folder (today Family) is made
under it with its notes inside. The seed knows its folder by an id only your
key derives, not by its name: if you already have a folder of your own by
that name, the seed leaves it alone and makes Family (2) instead, so it never
writes to or shares your folder. If you move the seed's folder out of the root
or to Trash, a rerun leaves it, its notes, and its grants as they are, and says
so. Once you empty it from Trash, its id stays taken on the server, and the
command stops at the folder step.
The import commits each document with an encrypted fingerprint of its fixture.
If it stops partway, run the
same command again. For the same dataset version it reuses the documents,
preserves moved documents and edits, and resumes missing uploads when the
recorded digest and byte length still match. Edited names and MIME types are preserved.
Before it resumes uploads, it checks that the document's first committed update
is its own, with the fixture fingerprint and content. A fingerprint copied into
a later edit does not count. If the check fails, run seed again, or permanently
delete that document on the web to skip it.
The command only adds attachments. If another device removes a slot during an
upload, the web app follows the edit and an encrypted fixture blob can remain
bound on the server. [Attachment binding follow-up](https://github.com/a2f0/tearleads/issues/3070)
A signed purge proof keeps a permanently deleted fixture out of future imports.
A changed seed manifest can produce a new set of documents.

### Roster and groups

`seed --roster` also seeds the dataset's organization groups (today a Family
group of four relatives). Each member gets an account whose recovery key is
derived from yours and the member's Continuity ID, so no one else can derive
it and every run reaches the same accounts. The command signs in as each
member to make their identity link, verifies the link as an Org Manager admin
would, adds the member to your roster under their contact name, and then to
the group, creating the group when your organization has none by that name.
A rerun finds the same members and changes nothing. Like the document import,
the roster step fails when one of your session's requests fails or the SDK
logs an error, because a read it waited on may then be partial.

With the roster in place, the command then shares each dataset folder with the
groups the dataset names (the Family folder gets a write grant to the Family
group), skipping a grant your organization already holds. A grant you removed
from the seed's folder is given back on the next `--roster` run, along with
anything you have put in that folder since. Each member then signs in again to
add their own line to the folder's note, so the note has several authors for
Get Info's attribution and for History, and adds the same way to its records:
an insurance policy's fields, a tracker's readings, and a to-do list's items. A
rerun adds nothing a document already has and signs no member in for it. Only
the seed's own folder is shared: a document you moved elsewhere keeps its
place, unshared and without member additions; the command says so. Without
`--roster` no grant or member addition is made.

Each member takes a seat in your organization, so on a billed organization
this raises the seat count. The screenshot run passes `--roster`; leave it
off for an account you only want documents in.

To diagnose an import, run the read-only check in a fresh local session:

```sh
bun run tearleads verify-seed --env production --trace
```

It discovers the documents through their folders, checks the original fixture
fields, rows and original folder links, and compares every decrypted attachment
with the pinned bytes.
Verification honors the SDK retry delay for deferred documents and gives the
verification session one hour, including discovery continuation requests.
Each CLI process has a 65-minute limit and attempts logout on interruption.
An edit, removal or missing download fails the check and identifies the fixture.
It reads root/Contacts fixtures only (folder notes change as members add to
them). Add `--trace` to `seed` for upload timing, or run
`scripts/dev/seedSyncRefusals.sh` to seed sync-refusal inspection fixtures.

## Restore a KeePass database

`restore-keepass` copies a KeePass 2 database (`.kdbx`, as written by
KeePassXC, KeePassX 2, or KeePass) into the signed-in account:

```sh
bun run tearleads restore-keepass ~/Passwords.kdbx --env staging
bun run tearleads restore-keepass vault.kdbx --name "Family Vault" --key-file vault.keyx
```

`scripts/dev/restoreKeepass.sh <dev|staging|prod> <file.kdbx> [options]` runs
the install, build, and traced restore in one step. By default it uses
[`--key-stdin`](#one-time-keys) as `scripts/dev/seedFromContinuity.sh` does for
`seed`, so nothing is saved in the Keychain or keyring; pass `--identity <id>`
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
`login` saved, or with [`--key-stdin`](#one-time-keys) a key typed at the
terminal. `--trace` names passcodes by position, never by title or URL, but
SDK log lines in it can include folder names, which are the database's group
names; see [Tracing](#tracing).

## Restore a matrix-secrets folder

`restore-matrix-secrets` copies a matrix-secrets folder, the local secret
store that each matrix clone links its `.secrets` to, into the signed-in
account, keeping its folder structure:

```sh
bun run tearleads restore-matrix-secrets ~/github/matrix-secrets --env staging
bun run tearleads restore-matrix-secrets ~/github/tearleads/.secrets --name "Tearleads secrets"
```

`scripts/dev/restoreMatrixSecrets.sh <dev|staging|prod> <directory> [options]`
runs the install, build, and restore in one step, always with `--trace`. By
default it uses [`--key-stdin`](#one-time-keys), as
`scripts/dev/restoreKeepass.sh` does for `restore-keepass`, so nothing is saved
in the Keychain or keyring; pass `--identity <id>` to use a saved identity
instead. It passes `--name` and `--identity` through and resolves a relative
folder from the directory you run it in. Without `--identity`, run it from a
terminal: it prompts for the recovery key.

```sh
scripts/dev/restoreMatrixSecrets.sh staging ~/github/matrix-secrets
```

`restore-matrix-secrets` reads the whole folder on this machine before it
signs in, so a wrong path fails without opening a session. It then creates one
new folder under your root, named after `--name`, else the directory (after
links, so `.secrets` gives the project's name); when a folder beside it
already has that name, the new one becomes `matrix-secrets (2)`, and so on.
Each directory becomes a child folder, so `tearleads/prod/app.env` lands in
`tearleads` › `prod`.

- A `.env` file (`app.env`, `shared.env`, `ci/secrets.env`) becomes a
  **.env file** document: one variable per `NAME=value` line, parsed as the app
  parses a `.env` file dropped into a folder. The app masks each value until it
  is revealed, and search indexes the names but never the values.
- Any other file (an App Store Connect `.p8` key, a service account `.json`,
  `main.tfvars`, a `.keystore`, a `README.md`) becomes a **passcode** titled
  with the file name. Its contents are one protected attribute, `Contents`,
  or `Contents (base64)` for a file that is not UTF-8 text, such as a keystore,
  so it is masked like a password and never indexed. The passcode records
  the file's path as its source and its modification time.

Every run makes a new folder; it never merges into an earlier restore. If a
run stops partway, delete its folder and run the command again. The report
counts what was left out: comment lines and any other line of a `.env` file
that is not `NAME=value`, which a `.env` document has no place for, hidden
entries (any name with a leading dot, such as `.DS_Store`, `.git`, or
`.env`), symbolic links inside the folder (not
followed), and files over 1 MiB. Reading is done by
[`@tearleads/matrix-secrets`](../matrix-secrets/README.md).

Like `restore-keepass`, it writes only to your personal organization, has a
65-minute limit, revokes its session when interrupted, and signs in with the
key `login` saved or a [`--key-stdin`](#one-time-keys) key. `--trace` names
documents by position ("file 3 of 70"), never by name or contents, but SDK log
lines in it can include folder names, which are the directory names; see
[Tracing](#tracing).

## Local backup and restore

`tearleads backup [output-file]` syncs non-paused organizations, folders,
documents, and attachments, then streams an encrypted `.tbu` v19 archive to
disk via a `0600` temp file (`--offline`, `--no-blobs`, `--no-password`,
`--force`, `--org`, `--ephemeral`). `tearleads restore <file.tbu>` replaces the
saved identity's local store (`--force`) or inspects metadata (`--inspect`).
Wrappers: `scripts/dev/backup.sh` and `scripts/dev/restore.sh`. See
[backup and restore](../../docs/backup-and-restore.md).

## Local data

`whoami`, `orgs`, `ls`, `seed`, `backup`, `restore-keepass`, and
`restore-matrix-secrets` keep the account's data in an encrypted store on this
machine (which `restore` replaces from a `.tbu` archive): the SQLite database
the client syncs into, and attachment bytes. A later run starts from it and
pulls only what changed since: in the CLI's own tests, a second `ls` and a
second `seed` each make fewer than half the API requests the first one did.

The store also carries what makes a device continuous from one run to the
next: the checkpoints that stop the API from rolling an organization's access
history back, the identities this account has verified, and the record of
writes still in progress.

Some runs start from an empty database in memory and leave nothing behind:

- `--ephemeral`, on any of the commands above.
- `--key-stdin` and `--api-url`, whose key or origin is for that run only.
- `verify-seed` and `seed-sync-refusals`, which always run in memory.
- The member accounts `seed --roster` signs in as.
- `login` and `register`, which only check that the key signs in.

### Where it lives

One directory per target, with one folder inside per identity, named for its
signing fingerprint:

| Platform | Directory |
| --- | --- |
| macOS | `~/Library/Application Support/tearleads/cli/<target>` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/tearleads/cli/<target>` |

`TEARLEADS_DATA_DIR`, an absolute path, replaces everything before
`<target>`. On any other platform it is the only way to have a data
directory; without one, every command runs as with `--ephemeral`.

```text
<target>/<signing fingerprint>/
  lock              held by the command using the store
  state.db          the database, encrypted with ChaCha20
  state.db-journal  present only while a write is in progress
  blobs/            attachment bytes, encrypted with AES-256-GCM
```

The folders are mode `0700` and the files `0600`. A symbolic link in place
of any of them is refused.

Every key is derived from the identity's signing key, so the store has no
secret of its own: whoever holds the recovery key can read it, and nobody
else. The database key, the blob key, and the key blob file names are made
under are separate, and differ per target.

### Inspecting and clearing

```sh
bun run tearleads storage path     # the target's directory
bun run tearleads storage status   # each identity's database and blob sizes
bun run tearleads storage clear    # remove the data, keep the recovery key
```

Each takes `--env`. `storage` reads the directory only: it never signs in or
reads the recovery keys. `logout` removes the active (or named) identity's
recovery key first and then clears its local data; if clearing stops (for
instance while another command holds the store lock), the key is already gone
and `storage clear` or `logout --all` removes the remaining folder.
`logout --all` removes every saved key and all local data for the target.

### One command at a time

A command holds the store's `lock` file, which names its process, from
before it opens the database until after it closes it. A second command for
the same identity and target says it is waiting, waits up to 30 seconds, and
then stops; `--ephemeral` runs it without the store instead. A lock left by
a command that was killed is taken over by the next one, and a write that
command left unfinished is rolled back when the database is next opened.

### When the store cannot be opened

A command stops, and changes nothing, when the database is damaged or was
written with another key, or when a newer version of the CLI wrote it. The
message names the two ways on: `tearleads storage clear` removes the store,
and the next command pulls everything again; `--ephemeral` leaves it alone
and runs without it. Clearing also drops the checkpoints described above, so
the store is never cleared for you.

## Tracing

Use `bun run tearleads seed --env production --trace` to see each fixture file
being staged, confirmed, or skipped, with its document key and upload timing.

Add `--trace` (or set `TEARLEADS_TRACE=1`) to see where a command spends its
time. Progress goes to stderr, so stdout stays the command's normal output:

```sh
bun run tearleads ls --trace
bun run tearleads ls --trace 2> trace.log
```

Each line starts with the wall-clock time and the seconds since the command
started. The trace shows each step (opening the local database, deriving keys,
signing in, reading memberships, listing folders, pulling folder metadata,
revoking the session) with its duration; every API request by method and path
template, with its outcome, client time, and the API's reported server and
database time; each sync lane run; and the SDK's own log lines. A summary at
the end totals each step and lists the endpoints that took the most time.

Requests show path templates, never IDs, queries, or bodies. SDK log lines
and labeled output from dependencies (`console.warn: ...`) can include folder
names, so treat a saved trace like the account's data.

## How it works

Every command that reads or writes an account starts a client, signs in,
pulls what it needs from the API, and revokes its session before it exits.
The client's database is the account's [local store](#local-data), or an
empty one in memory for a run that keeps nothing. The session itself is
never kept: each command signs in again. Organization names show as "name
not synced" until their profile documents are pulled, which this version
does not yet do.

A command fails rather than print a partial result when any API request
fails or gets no response, and also when its session cannot be revoked.
Names from the API are printed with control characters escaped.
`ls --org <id>` refuses an organization you do not belong to or whose sync
you paused, so it never downloads paused content, and does not list what an
earlier run saved of it.

The recovery key is the whole identity: anyone holding it can act as you. On
macOS it reaches the Keychain in-process via `Security.framework`, so items
trust the running binary (after an older CLI or Bun upgrade, delete the old item
in Keychain Access and re-run `login`). On Linux it uses D-Bus Secret Service.

## Tests

```sh
bun run --cwd packages/cli test
```

The end-to-end tests boot the API in-process, register accounts the way the
app does, and drive the CLI against it. CI runs them in five shards, one file
at a time, split by the per-file durations in
[`test-timings.json`](test-timings.json); see
[balancing shards by measured time](../../docs/developer/audits/test-optimization.md#balance-shards-by-measured-time).
