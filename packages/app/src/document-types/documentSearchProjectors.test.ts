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
    expect(projection).not.toBeNull();
    const combined = `${projection?.title} ${projection?.structuredText} ${projection?.bodyText}`;
    expect(combined).toContain("Acme Portal");
    expect(combined).toContain("admin@acme.example");
    expect(combined).toContain("portal.acme.example");
    expect(combined).toContain("Primary admin account");
    expect(combined).toContain("Region");
    expect(combined).toContain("us-east-1");
    expect(combined).toContain("Security Question");
    expect(combined).not.toContain("MyUltraSecretPassword");
    expect(combined).not.toContain("JBSWY3DPEHPK3PXP");
    expect(combined).not.toContain("SecretPetNameFluffy");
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
    expect(projection).not.toBeNull();
    const combined = `${projection?.title} ${projection?.structuredText} ${projection?.bodyText}`;
    expect(combined).toContain("Corporate Visa");
    expect(combined).toContain("Jane Doe");
    expect(combined).toContain("2029-12");
    expect(combined).not.toContain("4111");
    expect(combined).not.toContain("2222");
    expect(combined).not.toContain("3333");
    expect(combined).not.toContain("987");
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
    expect(projection).not.toBeNull();
    const combined = `${projection?.title} ${projection?.structuredText} ${projection?.bodyText}`;
    expect(combined).toContain(".env.production");
    expect(combined).toContain("DATABASE_URL");
    expect(combined).toContain("STRIPE_API_KEY");
    expect(combined).not.toContain("supersecret");
    expect(combined).not.toContain("sk_live_51SuperSecretValue");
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
    expect(projection).not.toBeNull();
    const combined = `${projection?.title} ${projection?.structuredText} ${projection?.bodyText}`;
    expect(combined).toContain("Grace");
    expect(combined).toContain("Hopper");
    expect(combined).toContain("Admiral");
    expect(combined).toContain("1906-12-09");
    expect(combined).toContain("grace@navy.example");
    expect(combined).not.toContain("mlkem768_raw_public_key_blob_xyz");
    expect(combined).not.toContain("usr_internal_998877");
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
  test("extractStoredDocumentSearchProjection typeText matches all Rust parity fixtures across every app document kind", () => {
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
