import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  docForSlug,
  publishedDocs,
  resolveDocHref,
  technicalDocPages,
} from "./technicalDocs";

const repositoryRoot = resolve(import.meta.dir, "../../..");

test("every published document exists with a unique slug", () => {
  for (const doc of publishedDocs) {
    expect(existsSync(resolve(repositoryRoot, doc.source))).toBe(true);
  }
  const slugs = publishedDocs.map((doc) => doc.slug);
  expect(new Set(slugs).size).toBe(slugs.length);
});

test("topic pages publish under their document", () => {
  for (const page of technicalDocPages) {
    const parent = docForSlug(page.parent ?? "");
    expect(parent.parent).toBeUndefined();
    expect(page.slug.startsWith(`${parent.slug}/`)).toBe(true);
    expect(
      page.source.startsWith(parent.source.replace(/(?:\/README)?\.md$/, "/")),
    ).toBe(true);
  }
});

test("links to published documents stay on the site", () => {
  const cases: readonly [string, string, string][] = [
    [
      "./keying-design.md#design-properties",
      "docs/cipher-suites.md",
      "/docs/keying-design/#design-properties",
    ],
    [
      "../docs/protocol-specification.md",
      "formal/README.md",
      "/docs/protocol-specification/",
    ],
    [
      "./protocol-specification/tlp-05-blobs.md#blob-stage-protocol",
      "docs/protocol-specification.md",
      "/docs/protocol-specification/blobs/#blob-stage-protocol",
    ],
    ["../formal/README.md", "docs/keying-design.md", "/docs/protocol-models/"],
    ["./tla/README.md", "formal/README.md", "/docs/protocol-models/tla/"],
    ["./tla/models.md", "formal/README.md", "/docs/protocol-models/models/"],
    ["./lean/README.md", "formal/README.md", "/docs/protocol-models/lean/"],
    [
      "./verification-gates.md",
      "formal/README.md",
      "/docs/protocol-models/verification-gates/",
    ],
    [
      "./keying-design/signed-container-deletion.md",
      "docs/keying-design.md",
      "/docs/keying-design/signed-container-deletion/",
    ],
    ["./access-plane.md", "docs/keying-design.md", "/docs/access-plane/"],
    [
      "../glossary/keys.md#content-key",
      "docs/keying-design/content-keys.md",
      "/docs/glossary/keys/#content-key",
    ],
    [
      "../keying-design.md",
      "docs/keying-design/overview.md",
      "/docs/keying-design/",
    ],
    // A database reference's source opens the rendered reference.
    [
      "../generated/database/sqlite.json",
      "docs/storage-layout.md",
      "/docs/database/sqlite/",
    ],
    [
      "../../generated/database/postgres.json",
      "docs/sync/attachment-retention.md",
      "/docs/database/postgres/",
    ],
    // Line anchors exist only on GitHub.
    [
      "../generated/database/postgres.json#L12",
      "docs/storage-layout.md",
      "https://github.com/a2f0/tearleads/blob/main/generated/database/postgres.json#L12",
    ],
    [
      "./limits-hard.md#L12",
      "docs/glossary.md",
      "https://github.com/a2f0/tearleads/blob/main/docs/limits-hard.md#L12",
    ],
  ];
  for (const [href, fromSource, expected] of cases) {
    expect(resolveDocHref(href, fromSource)).toBe(expected);
  }
});

test("other repository links go to GitHub", () => {
  expect(
    resolveDocHref(
      "../packages/crypto/src/challenge.ts#L3",
      "docs/cipher-suites.md",
    ),
  ).toBe(
    "https://github.com/a2f0/tearleads/blob/main/packages/crypto/src/challenge.ts#L3",
  );
  expect(resolveDocHref("../packages/api/", "docs/x.md")).toBe(
    "https://github.com/a2f0/tearleads/tree/main/packages/api",
  );
  expect(
    resolveDocHref("developer/audits/test-optimization.md", "docs/x.md"),
  ).toBe(
    "https://github.com/a2f0/tearleads/blob/main/docs/developer/audits/test-optimization.md",
  );
});

test("absolute URLs and fragments are kept", () => {
  for (const href of ["https://example.com/a", "mailto:a@b.c", "#section"]) {
    expect(resolveDocHref(href, "docs/x.md")).toBe(href);
  }
  expect(resolveDocHref("../../outside.md", "docs/x.md")).toBe(
    "../../outside.md",
  );
});
