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
  expect(
    resolveDocHref(
      "./keying-design.md#design-properties",
      "docs/cipher-suites.md",
    ),
  ).toBe("/docs/keying-design/#design-properties");
  expect(
    resolveDocHref("../docs/protocol-specification.md", "formal/README.md"),
  ).toBe("/docs/protocol-specification/");
  expect(resolveDocHref("../formal/README.md", "docs/keying-design.md")).toBe(
    "/docs/protocol-models/",
  );
  expect(resolveDocHref("./tla/README.md", "formal/README.md")).toBe(
    "/docs/protocol-models/tla/",
  );
  expect(resolveDocHref("./lean/README.md", "formal/README.md")).toBe(
    "/docs/protocol-models/lean/",
  );
  expect(resolveDocHref("./verification-gates.md", "formal/README.md")).toBe(
    "/docs/protocol-models/verification-gates/",
  );
  expect(
    resolveDocHref(
      "../glossary/keys.md#content-key",
      "docs/keying-design/content-keys.md",
    ),
  ).toBe("/docs/glossary/keys/#content-key");
  expect(
    resolveDocHref("../keying-design.md", "docs/keying-design/overview.md"),
  ).toBe("/docs/keying-design/");
  // A database reference's source opens the rendered reference.
  expect(
    resolveDocHref(
      "../generated/database/sqlite.json",
      "docs/storage-layout.md",
    ),
  ).toBe("/docs/database/sqlite/");
  expect(
    resolveDocHref(
      "../../generated/database/postgres.json",
      "docs/sync/attachment-retention.md",
    ),
  ).toBe("/docs/database/postgres/");
  // Line anchors exist only on GitHub.
  expect(
    resolveDocHref(
      "../generated/database/postgres.json#L12",
      "docs/storage-layout.md",
    ),
  ).toBe(
    "https://github.com/a2f0/tearleads/blob/main/generated/database/postgres.json#L12",
  );
  expect(resolveDocHref("./limits-hard.md#L12", "docs/glossary.md")).toBe(
    "https://github.com/a2f0/tearleads/blob/main/docs/limits-hard.md#L12",
  );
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
