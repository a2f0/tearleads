import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { devDependencies, workspaces } from "../../../package.json";

const root = resolve(import.meta.dir, "../../..");
// openapi-typescript needs the version 6 compiler API.
const versionSixWorkspace = "packages/openapi-types";

interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

function readManifest(directory: string): Promise<Manifest> {
  return Bun.file(join(directory, "package.json")).json();
}

/** The version an import of `typescript` in `directory` gets. */
async function typescriptVersion(directory: string): Promise<string> {
  const entry = Bun.resolveSync("typescript/package.json", directory);
  return ((await Bun.file(entry).json()) as Manifest).version;
}

test("only the OpenAPI generator can import TypeScript 6", async () => {
  // Bun hoists a package that others import without declaring it, so check
  // the installed tree and not only the manifests.
  const versions = Object.fromEntries(
    await Promise.all(
      [
        ".",
        ...workspaces,
        "node_modules/dependency-cruiser",
        `${versionSixWorkspace}/node_modules/openapi-typescript`,
      ].map(async (path) => [
        path,
        await typescriptVersion(realpathSync(join(root, path))),
      ]),
    ),
  ) as Record<string, string>;
  const current = devDependencies.typescript;
  expect(current).toMatch(/^7\./);
  expect(
    Object.entries(versions).filter(([, version]) => version !== current),
  ).toEqual([
    [versionSixWorkspace, "6.0.2"],
    [`${versionSixWorkspace}/node_modules/openapi-typescript`, "6.0.2"],
  ]);
});

test("nothing published depends on the OpenAPI generator", async () => {
  const generator = await readManifest(join(root, versionSixWorkspace));
  expect(generator.private).toBe(true);
  const dependents: string[] = [];
  for (const path of [".", ...workspaces]) {
    const manifest = await readManifest(join(root, path));
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
    ] as const) {
      if (manifest[field]?.[generator.name] !== undefined) {
        dependents.push(`${path} ${field}`);
      }
    }
  }
  expect(dependents).toEqual(["packages/validators devDependencies"]);
});
