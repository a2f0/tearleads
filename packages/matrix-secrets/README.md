# @tearleads/matrix-secrets

Reads a matrix-secrets folder (the local secret store `../matrix` links each
clone's `.secrets` to) into plain records: a tree of folders and the files in
them, each file's contents read whole. The
[CLI](../cli/README.md#restore-a-matrix-secrets-folder)'s
`restore-matrix-secrets` command uses it to restore the folder into Tearleads.

```ts
import { homedir } from "node:os";
import { join } from "node:path";
import { readMatrixSecrets } from "@tearleads/matrix-secrets";

const directory = join(homedir(), "github", "matrix-secrets");
const { root, skipped } = await readMatrixSecrets(directory);
root.folders; // subdirectories, recursively, sorted by name
root.files; // { kind: "env" | "text", text } or { kind: "binary", bytes }
```

- A file named like a `.env` file (`app.env`, `app.env.local`), by the same
  rule the app uses for a dropped file, is `env`. Any other UTF-8 file is
  `text`, and a file that is not UTF-8 or holds a NUL byte, such as an Android
  keystore, is `binary`. A UTF-8 byte-order mark is dropped.
- Folders and files are sorted by code unit, so a tree reads the same on every
  machine. Each records its `/`-separated path from the root, and each file
  its modification time.
- It follows a link to the folder itself, such as a clone's `.secrets`, and
  names the root after the link's target. It follows no link inside the
  folder, and leaves out every entry named with a leading dot (`.DS_Store`,
  `.git`, and `.env` too, since macOS metadata such as `._app.env` and editor
  swap files such as `.app.env.swp` are named like `.env` files), sockets,
  pipes, devices, and files over 1 MiB, counting each in `skipped`. A file is
  read through its descriptor, which must still be a regular file and not a
  link, and never more than one byte past the limit.
- More than 10,000 files and folders, a sign of a mistyped path such as `~`,
  stops the read. Failures are
  [`MatrixSecretsReadError`](src/readMatrixSecrets.ts)s with a `code`
  (`not-found`, `not-a-directory`, `too-many-entries`) and a message meant for
  the person restoring; any other error, such as a permission error, is passed
  through as it is.

It does not parse `.env` files: the CLI does that with the client SDK's
`parseEnvFileText`, the parser the app's `.env` documents use. The package
depends on no other workspace package (the `matrix-secrets-stays-leaf`
architecture rule), so it can be reused or removed on its own.

## Tests

```sh
bun run --cwd packages/matrix-secrets test
```

The tests build a folder in a temporary directory, with tiers, a keystore, a
file that is not UTF-8, hidden entries, and links, so they read no real
secrets.
