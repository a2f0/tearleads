import { mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const PRIVATE_KEY =
  "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMG\n-----END PRIVATE KEY-----\n";
export const KEYSTORE = new Uint8Array([
  0xfe, 0xed, 0xfe, 0xed, 0x00, 0x02, 0xff,
]);
export const MODIFIED = new Date("2026-10-22T15:07:10.000Z");

/** A small matrix-secrets folder: two tiers, a root, and what is left out. */
export async function writeSecretsFolder(base: string): Promise<string> {
  const secrets = join(base, "matrix-secrets");
  const prod = join(secrets, "tearleads", "prod");
  await mkdir(prod, { recursive: true });
  await mkdir(join(secrets, "tearleads", "staging"));
  await mkdir(join(secrets, "root"));
  await writeFile(join(secrets, "README.md"), "# Secrets\n");
  await writeFile(join(secrets, ".DS_Store"), new Uint8Array([0, 1]));
  await writeFile(
    join(secrets, "root", "root.env"),
    '# shared\nexport SHARED_TOKEN="s3cret Ω"\nEMPTY=\n',
  );
  await writeFile(
    join(prod, "app.env"),
    "API_KEY=abc123\n# rotated 2026-10-22\nDB_URL='postgres://u:p@h/db'\n",
  );
  await writeFile(join(prod, "AuthKey.p8"), PRIVATE_KEY);
  await writeFile(join(prod, "upload.keystore"), KEYSTORE);
  await utimes(join(prod, "AuthKey.p8"), MODIFIED, MODIFIED);
  await symlink(join(secrets, "tearleads"), join(secrets, "linked"));
  return secrets;
}
