import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishManifest, type Workspace } from "./publishManifest";

const fixtures: string[] = [];

afterEach(() => {
  for (const directory of fixtures.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(range: string, catalog = {}, catalogs = {}) {
  const root = mkdtempSync(join(tmpdir(), "publish-manifest-"));
  fixtures.push(root);
  const directory = join(root, "packages", "client-sdk");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ catalog, catalogs }),
  );
  return new Map<string, Workspace>([
    [
      "@tearleads/client-sdk",
      {
        directory,
        manifest: {
          name: "@tearleads/client-sdk",
          version: "0.1.0",
          exports: {},
          dependencies: { "@bufbuild/protobuf": range, zod: "4.6.7" },
        },
      },
    ],
  ]);
}

const imports = [{ source: 'import "@bufbuild/protobuf";\nimport "zod";' }];

test.each([
  ["catalog:", { "@bufbuild/protobuf": "2.11.0" }, {}, "^2.11.0"],
  [
    "catalog:pinned",
    {},
    { pinned: { "@bufbuild/protobuf": "2.3.4" } },
    "^2.3.4",
  ],
  ["2.5.6", {}, {}, "^2.5.6"],
])(
  "resolves the declared dependency range from %s",
  (range, catalog, catalogs, version) => {
    const manifest = publishManifest(
      fixture(range, catalog, catalogs),
      imports,
    );
    expect(manifest.dependencies).toEqual({
      "@bufbuild/protobuf": version,
      zod: "^4.6.7",
    });
  },
);

test("rejects a missing catalog value", () => {
  expect(() => publishManifest(fixture("catalog:pinned"), imports)).toThrow(
    "@bufbuild/protobuf is missing from the catalog:pinned catalog",
  );
});

test("requires an exact declared version", () => {
  expect(() => publishManifest(fixture("^2.11.0"), imports)).toThrow(
    "@bufbuild/protobuf needs an exact workspace version, not ^2.11.0",
  );
});

test("rejects conflicting versions across bundled workspaces", () => {
  const workspaces = fixture("2.11.0");
  workspaces.set("@tearleads/core", {
    directory: "unused",
    manifest: {
      name: "@tearleads/core",
      version: "0.1.0",
      exports: {},
      dependencies: { "@bufbuild/protobuf": "2.12.0" },
    },
  });
  expect(() => publishManifest(workspaces, imports)).toThrow(
    "bundled workspaces disagree on @bufbuild/protobuf",
  );
});
