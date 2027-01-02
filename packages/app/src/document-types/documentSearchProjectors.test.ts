import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS,
} from "@tearleads/app-domain/document-projectors/appDocumentProjectors";
import {
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
} from "@tearleads/app-domain/rust-document-projector-test-utils";
import {
  createDocumentProjectorRegistry,
  type DocumentRowSummary,
  ENV_FILE_DOCUMENT_KIND,
  ENV_FILE_NAME_FIELD,
  ENV_FILE_VARIABLE_KEY_FIELD,
  ENV_FILE_VARIABLE_VALUE_FIELD,
  ORGANIZATION_PROFILE_DOCUMENT_KIND,
} from "@tearleads/client-sdk";

const registry = createDocumentProjectorRegistry(
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
);

function buildTypeText(documentKind: string): string {
  const definition = registry.getDefinition(documentKind);
  return [
    registry.getStoredDocumentTypeLabel(documentKind),
    ...(definition?.searchAliases ?? []),
  ]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(" ")
    .replace(/\s+/gu, " ")
    .slice(0, 256);
}

function projectSearch(input: {
  readonly documentKind: string;
  readonly rows?: ReadonlyArray<DocumentRowSummary> | undefined;
  readonly structuredFields?: Readonly<Record<string, string>> | undefined;
  readonly text?: string | undefined;
}) {
  if (input.documentKind === ORGANIZATION_PROFILE_DOCUMENT_KIND) {
    return null;
  }
  const rows = input.rows ?? [];
  const structuredFields = input.structuredFields ?? {};
  const text = input.text ?? "";
  const state = projectDocumentWithRust({
    attachments: [],
    documentKind: input.documentKind,
    rows,
    structuredFields,
    text,
  });
  const extracted = extractDocumentSearchWithRust({
    attachments: [],
    documentKind: input.documentKind,
    rows,
    structuredFields: state.structuredFields,
    text,
    title: state.title,
  });
  return {
    ...extracted,
    typeText: buildTypeText(input.documentKind),
  };
}

/** What search finds a document by, and what it must never index. */
function expectIndexed(
  projection: ReturnType<typeof projectSearch>,
  text: {
    readonly found: ReadonlyArray<string>;
    readonly hidden: ReadonlyArray<string>;
  },
) {
  expect(projection).not.toBeNull();
  const combined = `${projection?.title} ${projection?.structuredText} ${projection?.bodyText}`;
  for (const part of text.found) expect(combined).toContain(part);
  for (const part of text.hidden) expect(combined).not.toContain(part);
}

describe("app document search projectors exclude sensitive fields", () => {
  test("passcode excludes password, otp, and protected attribute values", () => {
    const projection = projectSearch({
      documentKind: "passcode",
      rows: [
        {
          fields: {
            name: "Security Question",
            protected: "true",
            value: "SecretPetNameFluffy",
          },
          id: "row-1",
        },
        {
          fields: {
            name: "Region",
            protected: "false",
            value: "us-east-1",
          },
          id: "row-2",
        },
      ],
      structuredFields: {
        notes: "Primary admin account",
        otp: "otpauth://totp/Acme?secret=JBSWY3DPEHPK3PXP",
        password: "MyUltraSecretPassword!",
        title: "Acme Portal",
        url: "https://portal.acme.example",
        username: "admin@acme.example",
      },
    });
    expectIndexed(projection, {
      found: [
        "Acme Portal",
        "admin@acme.example",
        "portal.acme.example",
        "Primary admin account",
        "Region",
        "us-east-1",
        "Security Question",
      ],
      hidden: [
        "MyUltraSecretPassword",
        "JBSWY3DPEHPK3PXP",
        "SecretPetNameFluffy",
      ],
    });
  });

  test("credit_card excludes cardNumber and cvvCode", () => {
    const projection = projectSearch({
      documentKind: "credit_card",
      structuredFields: {
        cardNumber: "4111-2222-3333-4444",
        cvvCode: "987",
        expirationDate: "2029-12",
        issuer: "Corporate Visa",
        nameOnCard: "Jane Doe",
      },
    });
    expectIndexed(projection, {
      found: ["Corporate Visa", "Jane Doe", "2029-12"],
      hidden: ["4111", "2222", "3333", "987"],
    });
  });

  test("env_file indexes file name and variable keys but excludes variable values", () => {
    const projection = projectSearch({
      documentKind: ENV_FILE_DOCUMENT_KIND,
      rows: [
        {
          fields: {
            [ENV_FILE_VARIABLE_KEY_FIELD]: "DATABASE_URL",
            [ENV_FILE_VARIABLE_VALUE_FIELD]:
              "postgres://user:supersecret@db.internal/app",
          },
          id: "row-1",
        },
        {
          fields: {
            [ENV_FILE_VARIABLE_KEY_FIELD]: "STRIPE_API_KEY",
            [ENV_FILE_VARIABLE_VALUE_FIELD]: "sk_live_51SuperSecretValue",
          },
          id: "row-2",
        },
      ],
      structuredFields: {
        [ENV_FILE_NAME_FIELD]: ".env.production",
      },
    });
    expectIndexed(projection, {
      found: [".env.production", "DATABASE_URL", "STRIPE_API_KEY"],
      hidden: ["supersecret", "sk_live_51SuperSecretValue"],
    });
  });

  test("contact indexes display fields and rows while excluding internal key and identity metadata", () => {
    const projection = projectSearch({
      documentKind: "contact",
      rows: [
        {
          fields: {
            label: "Work",
            recordType: "email",
            value: "grace@navy.example",
          },
          id: "row-1",
        },
      ],
      structuredFields: {
        birthday: "1906-12-09",
        encapsulationPublicKey: "mlkem768_raw_public_key_blob_xyz",
        firstName: "Grace",
        isSelf: "true",
        lastName: "Hopper",
        nickname: "Admiral",
        userId: "usr_internal_998877",
      },
    });
    expectIndexed(projection, {
      found: ["Grace", "Hopper", "Admiral", "1906-12-09", "grace@navy.example"],
      hidden: ["mlkem768_raw_public_key_blob_xyz", "usr_internal_998877"],
    });
    expect(projection?.typeText).toBe("contact contacts");
  });
});

interface ParityFixtureEntry {
  readonly kind: string;
  readonly expected: {
    readonly search: { readonly typeText: string } | null;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseParityFixtureEntry(
  line: string,
  relPath: string,
): ParityFixtureEntry {
  const parsed: unknown = JSON.parse(line);
  const kind = isRecord(parsed) ? Reflect.get(parsed, "kind") : undefined;
  if (!isRecord(parsed) || typeof kind !== "string") {
    throw new Error(`Invalid parity fixture entry kind in ${relPath}`);
  }
  const expected = Reflect.get(parsed, "expected");
  if (!isRecord(expected) || !("search" in expected)) {
    throw new Error(`Invalid parity fixture expected.search in ${relPath}`);
  }
  const search = Reflect.get(expected, "search");
  if (search === null) {
    return { expected: { search: null }, kind };
  }
  const typeText = isRecord(search)
    ? Reflect.get(search, "typeText")
    : undefined;
  if (!isRecord(search) || typeof typeText !== "string") {
    throw new Error(
      `Invalid parity fixture expected.search.typeText in ${relPath}`,
    );
  }
  return {
    expected: { search: { typeText } },
    kind,
  };
}

describe("documentSearchProjectors parity fixtures", () => {
  test("registry labels and searchAliases typeText match all Rust parity fixtures across every app document kind", () => {
    const repoRoot = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../..",
    );
    const fixtureFiles = [
      "packages/core/crates/tearleads-engine/src/fixtures/ts_projector_parity_identity.jsonl",
      "packages/core/crates/tearleads-engine/src/fixtures/ts_projector_parity_records.jsonl",
    ];
    const seenSearchableKinds = new Set<string>();

    for (const relPath of fixtureFiles) {
      const lines = readFileSync(resolve(repoRoot, relPath), "utf8")
        .trimEnd()
        .split("\n");
      for (const line of lines) {
        const entry = parseParityFixtureEntry(line, relPath);
        const projection = projectSearch({ documentKind: entry.kind });
        if (entry.expected.search === null) {
          expect(projection).toBeNull();
        } else {
          seenSearchableKinds.add(entry.kind);
          expect(projection?.typeText).toBe(entry.expected.search.typeText);
        }
      }
    }

    for (const definition of APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS) {
      expect(seenSearchableKinds.has(definition.kind)).toBe(true);
    }
  });
});
