# matrix-secrets restore and export

The CLI moves a matrix-secrets folder into a Tearleads account and back out
again. Both commands sign in like the rest of the [CLI](README.md).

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
default it uses [`--key-stdin`](README.md#one-time-keys), as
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
key `login` saved or a [`--key-stdin`](README.md#one-time-keys) key.
`--trace` names documents by position ("file 3 of 70"), never by name or
contents, but SDK log lines in it can include folder names, which are the
directory names; see [Tracing](README.md#tracing).

## Export a matrix-secrets folder

`export-matrix-secrets` is the way back: it writes a folder that
`restore-matrix-secrets` made, as it stands now in the account, edits included,
to a matrix-secrets folder on this machine:

```sh
bun run tearleads export-matrix-secrets ~/github/matrix-secrets --env staging
bun run tearleads export-matrix-secrets ~/new --name "matrix-secrets (2)"
```

`scripts/dev/exportMatrixSecrets.sh <dev|staging|prod> <directory> [options]`
installs, builds, and exports in one step, with `--trace` and, unless
`--identity` is given, [`--key-stdin`](README.md#one-time-keys), as
`scripts/dev/restoreMatrixSecrets.sh` does; it takes the same `--name` and
`--identity`.

```sh
scripts/dev/exportMatrixSecrets.sh prod ~/github/matrix-secrets
```

The directory must be missing (it is made, with any missing parents) or empty,
a link to an empty folder included: nothing is ever overwritten. That
is checked before signing in. `--name` picks the folder to export: a folder
directly under your root with that name, or any folder of your personal
organization by its ID (the restore prints it, and `tearleads ls` lists
them). Without `--name` it is the folder named after the directory, after
links, the name a restore of that directory gives it, so
`export-matrix-secrets ~/github/matrix-secrets` reads back the folder
`restore-matrix-secrets ~/github/matrix-secrets` made. Each folder beneath it
becomes a directory, and each document a file named after it:

- A **.env file** document is written as its file name, one line per
  variable, in order. A value is written bare when a shell would keep it as it
  is, else in single quotes, else (when it holds a `'`) in double quotes, so
  that a shell sourcing the file, as the release scripts do, and the app's
  `.env` parser both read back the same value. A blank row is skipped.
- A **passcode** with a `Contents` attribute is written as its title, holding
  that value; one with `Contents (base64)` holds the decoded bytes.
- Any other document, such as a passcode with neither, is left out and counted.

It reads every document before it writes anything, and writes nothing when one
cannot be written: a variable whose name is not a variable name, or whose value
spans lines or holds a `'` together with `"`, `$`, `` ` ``, or `\`, which no
`.env` line quotes the same way for both readers; a `Contents (base64)` that is
not base64; or a document with no name. Each is listed, by path and variable
name but never by value, to fix in the app. Two names that one disk would take
as one file, such as `App.env` and `app.env`, are refused too. Directories it
makes are `0700` and files `0600`, the private folders the release scripts link
a clone's `.secrets` to; an empty directory that already exists keeps its own
mode. Writing is done by
[`@tearleads/matrix-secrets`](../matrix-secrets/README.md).

What the restore left out does not come back: comments and other lines that
are not `NAME=value` in `.env` files, hidden entries, links, and files over
1 MiB. Files get the time they are written, not the restored file's
modification time, which a passcode keeps as its source but an edit in the app
does not change. A `.env` file comes back in the same order with the same
values, but not byte for byte: `DB_URL='postgres://u:p@h/db'` comes back as
`DB_URL=postgres://u:p@h/db`.

It signs in as the restore does and reads only: a document is opened to pull
and never to push. It always starts from an empty database in memory and
leaves nothing behind, like `verify-seed` (see
[local data](README.md#local-data)): a saved store lists only what changed
since its last run, and an export needs every document.
