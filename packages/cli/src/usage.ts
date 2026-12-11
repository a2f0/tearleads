export const usage = `Usage: tearleads <command> [--env production|staging|development] [--identity <id>] [--org <id>] [--trace]
       tearleads <command> --ephemeral
       tearleads <command> --key-stdin [--api-url <origin>]
       tearleads login [--label <label>] [--env <target>]
       tearleads register [--label <label>] [--accept-terms]
       tearleads identities [--env <target>]
       tearleads switch <identity> [--env <target>]
       tearleads logout [<identity> | --all] [--env <target>]
       tearleads seed [--roster [--accept-terms]]
       tearleads seed-sync-refusals [output-file] [--no-password] [--force] [--skip-remote] [--accept-terms]
       tearleads backup [output-file] [--offline] [--no-blobs] [--no-password] [--force] [--org <id>] [--ephemeral]
       tearleads restore <file.tbu> [--inspect] [--force]
       tearleads restore-keepass <file.kdbx> [--name <folder>] [--key-file <path>]
       tearleads restore-matrix-secrets <directory> [--name <folder>]
       tearleads export-keepass <file.kdbx> [--name <folder>]
       tearleads export-matrix-secrets <directory> [--name <folder>]
       tearleads storage path|status|clear [--env <target>]

Commands:
  login      Save a recovery key (seed phrase) for the target in the macOS
             Keychain or the Linux desktop keyring and make it active. Reads
             it from the terminal without echo, or from piped stdin. Optional
             --label names the identity locally.
  register   Create the account for a recovery key, as a new app install does,
             then save the key like login. An existing account is left as is.
  identities List the target's saved identities and mark the active one.
  switch     Choose which saved identity is active for the target, by unique
             fingerprint prefix or local label.
  logout     Remove the active (or named) saved identity's recovery key and
             local data, or with --all remove every identity for the target.
  whoami     Show the signed-in user, signing fingerprint, and organization.
  orgs       List the organizations you belong to.
  seed       Sync the Continuity screenshot dataset to your personal organization.
  seed-sync-refusals  Seed live Trash/read-only refusal fixtures and export a
             .tbu archive populated with local refusal and recovery states.
  verify-seed  Check the original fixture contents and bytes from a fresh session.
  ls         List the folders of your organization, or of --org <id>.
  backup     Sync your account (including attachments) and write a streamed
             .tbu v19 backup archive. Pass --offline to export local data
             without contacting the API, --no-blobs to omit attachments,
             --no-password for an unencrypted archive, or --force to overwrite.
  restore    Restore a .tbu v19 backup archive into the saved identity's local
             encrypted store, or pass --inspect to view its header and summary.
             Pass --force to replace local data without prompting.
  restore-keepass  Restore a KeePass (.kdbx) database into a new folder under
             your root: one folder per group, one passcode per entry.
  restore-matrix-secrets  Restore a matrix-secrets folder into a new folder
             under your root: one folder per directory, one .env file per .env
             file, and one passcode per other file.
  export-keepass  Write a folder as a new KeePass (.kdbx) database: one group
             per folder, one entry per passcode.
  export-matrix-secrets  Write a restored matrix-secrets folder back out to a
             new or empty directory: one directory per folder, one .env file
             per .env file, and one file per passcode with Contents.
  storage    Show where the target's local data is kept (path), what is there
             (status), or remove it and keep the recovery keys (clear).

--env defaults to production; development is the local API at
http://localhost:3001. Each target can hold multiple saved identities; commands
sign in as the active one unless --identity <id> (fingerprint prefix or label)
overrides it for that command. Every command that reads or writes an account
signs in and revokes its session before exiting.

whoami, orgs, ls, seed, backup, and the import restore commands keep each
identity's data in an encrypted local store between runs, so a later run pulls
only what changed; restore replaces that local store from a .tbu backup archive.
--ephemeral makes one of them start from an empty database in memory instead
and leave nothing behind, as verify-seed, seed-sync-refusals, the export
commands, and any command with --key-stdin or --api-url always do. storage
shows and clears the store.

--key-stdin reads a one-time recovery key for commands that sign in (not
login, logout, identities, switch, restore, or storage), from the terminal
without echo or from piped stdin, and keeps it out of the Keychain or keyring.
It cannot be combined with --identity or --label. backup (without --no-password),
restore-keepass, and export-keepass also read a password, so with --key-stdin
they need a terminal to ask for both.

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

export-keepass picks the folder to export with --name, by its name under your
root or its ID (default: the file's name without .kdbx), and asks twice for the
new database's master password. It writes KDBX 4 with Argon2id, keeps the
KeePass entry IDs of passcodes restore-keepass made, and writes the file 0600;
it never overwrites, and documents that are not passcodes and attachments are
left out.

export-matrix-secrets picks the folder to export with --name, by its name
under your root or its ID (default: the directory's name, as restore names
it), and writes nothing unless every .env value can be written as a line a
shell and the app both read back unchanged. Folders it makes are 0700 and
files 0600; it never overwrites, and documents that hold no file are left out.

--trace (or TEARLEADS_TRACE=1) prints timestamped progress to stderr: each
step, API request, and sync lane run with its duration, then a summary of
where the time went.`;
