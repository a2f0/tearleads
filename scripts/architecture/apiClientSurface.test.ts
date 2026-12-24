import { expect, test } from "bun:test";
import { withTypeScript } from "../lib/typescriptApi";
import {
  apiClientIndexPath,
  apiClientPackageJsonPath,
  apiClientRootExports,
  findEntryExportViolations,
  findPackageExportViolations,
} from "./apiClientSurface";

const index = apiClientIndexPath;
const manifest = apiClientPackageJsonPath;

const entryExportViolations = (source: string, allowed: readonly string[]) =>
  withTypeScript((api) => findEntryExportViolations(api, source, allowed));

// The live package is checked by `lint:architecture`, which reads other
// workspaces' files outside this Turbo task's hash; these tests stay pure.
test("the allowlist names each export once", () => {
  expect(new Set(apiClientRootExports).size).toBe(apiClientRootExports.length);
});

test("an entry exporting exactly the allowed names passes", async () => {
  expect(
    await entryExportViolations(
      [
        'export { ApiClient } from "./ApiClient";',
        'export { type RequestResult, ApiNetworkError } from "./types";',
        'export type { RequestFailure as Failure } from "./types";',
      ].join("\n"),
      ["ApiClient", "ApiNetworkError", "Failure", "RequestResult"],
    ),
  ).toEqual([]);
});

test("a protocol type, a local declaration or a default export is outside the surface", async () => {
  expect(
    await entryExportViolations(
      [
        'export { ApiClient } from "./ApiClient";',
        'export type { ContainerKekWireLevel } from "@tearleads/validators/response";',
        "export const REQUEST_DEADLINE_MS = 250;",
        "export interface RequestTarget { readonly id: string }",
        "export const { isRequestTarget, nested: [signed] } = guards;",
        "export default class Client {}",
      ].join("\n"),
      ["ApiClient"],
    ),
  ).toEqual(
    [
      "ContainerKekWireLevel",
      "REQUEST_DEADLINE_MS",
      "RequestTarget",
      "isRequestTarget",
      "signed",
      "default",
    ].map((name) => ({
      detail: `exports ${name}, which is not part of the transport surface`,
      path: index,
    })),
  );
});

test("a wildcard re-export and a stale allowed name are violations", async () => {
  expect(
    await entryExportViolations(
      ['export * from "./types";', 'export * as routes from "./routes";'].join(
        "\n",
      ),
      ["ApiClient"],
    ),
  ).toEqual([
    {
      detail:
        're-exports a whole module (export * from "./types";); export names explicitly',
      path: index,
    },
    {
      detail:
        're-exports a whole module (export * as routes from "./routes";); export names explicitly',
      path: index,
    },
    {
      detail:
        "no longer exports ApiClient; remove it from apiClientRootExports",
      path: index,
    },
  ]);
});

test("the package may publish only its root index", () => {
  expect(
    findPackageExportViolations({ exports: { ".": "./src/index.ts" } }),
  ).toEqual([]);
  expect(
    findPackageExportViolations({
      exports: { ".": "./src/index.ts", "./types": "./src/types.ts" },
    }),
  ).toEqual([
    {
      detail: "exports subpath ./types; publish only the root entry point",
      path: manifest,
    },
  ]);
  for (const packageJson of [
    {},
    { exports: { ".": "./src/ApiClient.ts" } },
    { exports: "./src/index.ts" },
  ])
    expect(findPackageExportViolations(packageJson)).toContainEqual({
      detail: "root export should be ./src/index.ts",
      path: manifest,
    });
});
