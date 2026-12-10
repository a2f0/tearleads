import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS,
} from "@tearleads/app-domain/document-projectors/appDocumentProjectors";
import {
  ENV_FILE_DOCUMENT_KIND,
  ENV_FILE_NAME_FIELD,
  ENV_FILE_VARIABLE_KEY_FIELD,
  ENV_FILE_VARIABLE_VALUE_FIELD,
  extractStoredDocumentSearchProjection,
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "@tearleads/client-sdk";
import { createDocument, LoroMap } from "@tearleads/loro";

let nextRowId = 1;

function appendRow(
  doc: Awaited<ReturnType<typeof createDocument>>,
  fields: Record<string, string>,
): void {
  const rows = doc.getList("rows");
  const row = rows.pushContainer(new LoroMap());
  row.set("@id", `row-${nextRowId++}`);
  for (const [key, value] of Object.entries(fields)) {
    row.set(key, value);
  }
}

describe("app document search projectors exclude sensitive fields", () => {
  test("passcode excludes password, otp, and protected attribute values", async () => {
    const doc = await createDocument("projector-test-peer");
    try {
      initializeStoredDocumentKind(doc, "passcode");
      writeStoredDocumentFields(doc, "passcode", {
        notes: "Primary admin account",
        otp: "otpauth://totp/Acme?secret=JBSWY3DPEHPK3PXP",
        password: "MyUltraSecretPassword!",
        title: "Acme Portal",
        url: "https://portal.acme.example",
        username: "admin@acme.example",
      });
      appendRow(doc, {
        name: "Security Question",
        protected: "true",
        value: "SecretPetNameFluffy",
      });
      appendRow(doc, {
        name: "Region",
        protected: "false",
        value: "us-east-1",
      });
      doc.commit();

      const projection = extractStoredDocumentSearchProjection(
        doc,
        APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      );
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
    } finally {
      doc.free();
    }
  });

  test("credit_card excludes cardNumber and cvvCode", async () => {
    const doc = await createDocument("projector-test-peer");
    try {
      initializeStoredDocumentKind(doc, "credit_card");
      writeStoredDocumentFields(doc, "credit_card", {
        cardNumber: "4111-2222-3333-4444",
        cvvCode: "987",
        expirationDate: "2029-12",
        issuer: "Corporate Visa",
        nameOnCard: "Jane Doe",
      });
      doc.commit();

      const projection = extractStoredDocumentSearchProjection(
        doc,
        APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      );
      expect(projection).not.toBeNull();
      const combined = `${projection?.title} ${projection?.structuredText} ${projection?.bodyText}`;
      expect(combined).toContain("Corporate Visa");
      expect(combined).toContain("Jane Doe");
      expect(combined).toContain("2029-12");
      expect(combined).not.toContain("4111");
      expect(combined).not.toContain("2222");
      expect(combined).not.toContain("3333");
      expect(combined).not.toContain("987");
    } finally {
      doc.free();
    }
  });

  test("env_file indexes file name and variable keys but excludes variable values", async () => {
    const doc = await createDocument("projector-test-peer");
    try {
      initializeStoredDocumentKind(doc, ENV_FILE_DOCUMENT_KIND);
      writeStoredDocumentFields(doc, ENV_FILE_DOCUMENT_KIND, {
        [ENV_FILE_NAME_FIELD]: ".env.production",
      });
      appendRow(doc, {
        [ENV_FILE_VARIABLE_KEY_FIELD]: "DATABASE_URL",
        [ENV_FILE_VARIABLE_VALUE_FIELD]:
          "postgres://user:supersecret@db.internal/app",
      });
      appendRow(doc, {
        [ENV_FILE_VARIABLE_KEY_FIELD]: "STRIPE_API_KEY",
        [ENV_FILE_VARIABLE_VALUE_FIELD]: "sk_live_51SuperSecretValue",
      });
      doc.commit();

      const projection = extractStoredDocumentSearchProjection(
        doc,
        APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      );
      expect(projection).not.toBeNull();
      const combined = `${projection?.title} ${projection?.structuredText} ${projection?.bodyText}`;
      expect(combined).toContain(".env.production");
      expect(combined).toContain("DATABASE_URL");
      expect(combined).toContain("STRIPE_API_KEY");
      expect(combined).not.toContain("supersecret");
      expect(combined).not.toContain("sk_live_51SuperSecretValue");
    } finally {
      doc.free();
    }
  });

  test("contact indexes display fields and rows while excluding internal key and identity metadata", async () => {
    const doc = await createDocument("projector-test-peer");
    try {
      initializeStoredDocumentKind(doc, "contact");
      writeStoredDocumentFields(doc, "contact", {
        birthday: "1906-12-09",
        encapsulationPublicKey: "mlkem768_raw_public_key_blob_xyz",
        firstName: "Grace",
        isSelf: "true",
        lastName: "Hopper",
        nickname: "Admiral",
        userId: "usr_internal_998877",
      });
      appendRow(doc, {
        label: "Work",
        recordType: "email",
        value: "grace@navy.example",
      });
      doc.commit();

      const projection = extractStoredDocumentSearchProjection(
        doc,
        APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      );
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
    } finally {
      doc.free();
    }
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
  test("extractStoredDocumentSearchProjection typeText matches all Rust parity fixtures across every app document kind", async () => {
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
        const doc = await createDocument("projector-type-text-parity-peer");
        try {
          initializeStoredDocumentKind(
            doc,
            entry.kind,
            APP_DOCUMENT_PROJECTOR_DEFINITIONS,
          );
          doc.commit();
          const projection = extractStoredDocumentSearchProjection(
            doc,
            APP_DOCUMENT_PROJECTOR_DEFINITIONS,
          );
          if (entry.expected.search === null) {
            expect(projection).toBeNull();
          } else {
            seenSearchableKinds.add(entry.kind);
            expect(projection?.typeText).toBe(entry.expected.search.typeText);
          }
        } finally {
          doc.free();
        }
      }
    }

    for (const definition of APP_DOCUMENT_TYPE_PROJECTOR_DEFINITIONS) {
      expect(seenSearchableKinds.has(definition.kind)).toBe(true);
    }
  });
});
