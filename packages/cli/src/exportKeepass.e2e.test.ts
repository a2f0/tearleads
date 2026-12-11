import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import {
  type KeepassEntry,
  type KeepassGroup,
  readKeepassDatabase,
} from "@tearleads/keepass";
import { createKeepassTestDatabase } from "@tearleads/keepass/test-database";
import { runCli } from "./cli";
import {
  saveTestIdentity,
  serveCliTestApi,
  testContext,
} from "./cli.testUtils";
import { addDocument, editDocument } from "./folderDocument.testUtils";
import { keepassUuid } from "./keepass/entryFromPasscode";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";

const MASTER_PASSWORD = "correct horse";

const vault = () =>
  createKeepassTestDatabase({
    name: "Family Vault",
    password: MASTER_PASSWORD,
    root: {
      name: "Root",
      entries: [
        {
          fields: { Title: "Bank", UserName: "root" },
          protectedFields: { Password: "rootpw" },
        },
      ],
      groups: [
        {
          name: "Email",
          groups: [
            {
              name: "Work",
              entries: [
                {
                  fields: {
                    "Account number": "12-34",
                    Notes: "line one\nline two",
                    Title: "Mail",
                    URL: "https://mail.example.com",
                    UserName: "alice",
                  },
                  protectedFields: {
                    PIN: "4321",
                    Password: "s3cret-Ω",
                    otp: "otpauth://totp/Mail:alice?secret=JBSWY3DPEHPK3PXP",
                  },
                  tags: ["work", "mail"],
                },
              ],
            },
          ],
        },
      ],
    },
  });

/** Every entry by its group path, without what an export restamps. */
function entriesByPath(group: KeepassGroup, path = "") {
  const entries: Record<string, Omit<KeepassEntry, "modifiedAt">> = {};
  const visit = (at: KeepassGroup, prefix: string) => {
    for (const { modifiedAt, ...entry } of at.entries) {
      entries[`${prefix}${entry.title}`] = {
        ...entry,
        // An export writes the TOTP link first; KeePass keys are unordered.
        customFields: [...entry.customFields].sort((a, b) =>
          a.name < b.name ? -1 : 1,
        ),
      };
    }
    for (const child of at.groups) visit(child, `${prefix}${child.name}/`);
  };
  visit(group, path);
  return entries;
}

/** Every group's KeePass UUID by its path. */
function groupIds(group: KeepassGroup, path = ""): Record<string, string> {
  return Object.assign(
    { [path]: group.id },
    ...group.groups.map((child) => groupIds(child, `${path}/${child.name}`)),
  );
}

test("export-keepass writes a restored folder back out as a KeePass database", async () => {
  await initializeApiDatabase();
  let requests = 0;
  const server = serveCliTestApi((request) => {
    requests++;
    return routeApp.fetch(request);
  });
  const base = await realpath(await mkdtemp(join(tmpdir(), "tearleads-kx-")));
  try {
    const apiBaseUrl = server.url.origin;
    const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);
    const input = join(base, "vault.kdbx");
    await Bun.write(input, await vault());
    const original = await readKeepassDatabase(await readFile(input), {
      password: MASTER_PASSWORD,
    });
    // A saved store, so a later export starts from what an earlier one pulled.
    const { context, keyStore, output } = testContext({
      apiBaseUrl,
      dataDir: join(base, "data"),
      password: MASTER_PASSWORD,
    });
    await saveTestIdentity(keyStore, "staging", seedPhrase);
    const run = (...argv: string[]) => {
      output.stdout.length = 0;
      output.stderr.length = 0;
      return runCli([...argv, "--env", "staging"], context);
    };

    expect(await run("restore-keepass", input)).toBe(0);
    const folderId = /" \(([^)]+)\) on staging/u.exec(
      output.stdout[0] ?? "",
    )?.[1];
    expect(folderId).toBeString();
    // Another device's passcode and .env file, typed in rather than restored.
    await addDocument(apiBaseUrl, seedPhrase, ["Family Vault", "Email"], {
      fields: { expirationDate: "2027-01-31", tags: "dev", title: "GitHub" },
      kind: "passcode",
      rows: [{ name: "Recovery codes", protected: "true", value: "a b c" }],
      sourceId: "github",
    });
    await addDocument(apiBaseUrl, seedPhrase, ["Family Vault"], {
      fields: { fileName: "app.env" },
      kind: "env_file",
      rows: [{ key: "API_KEY", value: "abc123" }],
      sourceId: "app.env",
    });

    // The file's name picks the folder the restore named after the database.
    const out = join(base, "Family Vault.kdbx");
    expect(await run("export-keepass", out)).toBe(0);
    expect(output.stderr).toEqual([]);
    expect(output.stdout).toEqual([
      `Exported 3 passcodes in 3 folders from "Family Vault" (${folderId}) on staging to ${out}.`,
      "Left out: 1 document that is not a passcode.",
    ]);
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    const exported = await readKeepassDatabase(await readFile(out), {
      password: MASTER_PASSWORD,
    });
    expect(exported.name).toBe("Family Vault");
    expect(exported.root.name).toBe("Family Vault");
    expect(exported.root.id).toBe(keepassUuid(folderId ?? "") ?? "");
    // Restored entries come back as they were, each with its own UUID.
    const { "Email/GitHub": github, ...restored } = entriesByPath(
      exported.root,
    );
    expect(restored).toEqual(entriesByPath(original.root));
    expect(github).toMatchObject({
      customFields: [
        { name: "Recovery codes", protected: true, value: "a b c" },
      ],
      expiresAt: new Date(2027, 0, 31, 23, 59, 59).toISOString(),
      tags: ["dev"],
      title: "GitHub",
    });

    // An existing file is refused before any request.
    requests = 0;
    expect(await run("export-keepass", out, "--name", "Missing")).toBe(1);
    expect(output.stderr).toEqual([
      `${out} already exists; export to a new file, so nothing is overwritten.`,
    ]);
    expect(requests).toBe(0);

    const other = join(base, "other.kdbx");
    expect(await run("export-keepass", other)).toBe(1);
    expect(output.stderr).toEqual([
      `No folder named "other" under your root on staging; pass --name with the folder's name or ID (tearleads ls lists them).`,
    ]);

    // --name picks the folder by ID too, under any file name.
    expect(await run("export-keepass", other, "--name", folderId ?? "")).toBe(
      0,
    );
    expect(output.stdout[0]).toStartWith(
      `Exported 3 passcodes in 3 folders from "Family Vault" (${folderId})`,
    );
    const again = await readKeepassDatabase(await readFile(other), {
      password: MASTER_PASSWORD,
    });
    // Every export gives a folder or passcode the same UUID, so KeePass
    // merges a later export into an earlier one rather than adding copies.
    expect(groupIds(again.root)).toEqual(groupIds(exported.root));
    const { "Email/GitHub": githubAgain, ...restoredAgain } = entriesByPath(
      again.root,
    );
    expect(restoredAgain).toEqual(restored);
    expect(githubAgain?.id).toBe(github?.id ?? "none");

    // An expiry another device left invalid stops the export, whole.
    await editDocument(
      apiBaseUrl,
      seedPhrase,
      ["Family Vault", "Email"],
      "GitHub",
      {
        fields: { expirationDate: "2027-02-30" },
        kind: "passcode",
      },
    );
    const refused = join(base, "refused.kdbx");
    expect(await run("export-keepass", refused, "--name", "Family Vault")).toBe(
      1,
    );
    expect(output.stderr).toEqual([
      "Cannot write Email/GitHub: its expiry date is not a YYYY-MM-DD date.",
      `Nothing was written to ${refused}: fix 1 passcode in the app, then run the export again.`,
    ]);
    expect(existsSync(refused)).toBe(false);
  } finally {
    await server.stop(true);
    await rm(base, { force: true, recursive: true });
  }
}, 120_000);
