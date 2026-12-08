import {
  PASSCODE_ATTRIBUTE_NAME_FIELD,
  PASSCODE_ATTRIBUTE_VALUE_FIELD,
  PASSCODE_DOCUMENT_KIND,
  type PasscodeDocumentFields,
} from "@tearleads/app-domain/passcode";
import {
  ENV_FILE_DOCUMENT_KIND,
  ENV_FILE_NAME_FIELD,
  ENV_FILE_VARIABLE_KEY_FIELD,
  ENV_FILE_VARIABLE_VALUE_FIELD,
} from "@tearleads/client-sdk";
import type { MatrixSecretsOutputFile } from "@tearleads/matrix-secrets";
import { envFileLine } from "./envFileText";
import {
  BASE64_CONTENTS_ATTRIBUTE,
  CONTENTS_ATTRIBUTE,
} from "./secretDocuments";

const PASSCODE_TITLE_FIELD: keyof PasscodeDocumentFields = "title";

/** A document of an exported folder, as the export reads it. */
export interface SecretDocument {
  readonly kind: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<Readonly<Record<string, string>>>;
}

/**
 * The file a document is exported as: a `.env` document's file, or a
 * passcode's `Contents`. A document that holds neither is not a file, and
 * one that cannot be written gets a problem for the person to fix.
 */
export type SecretFile =
  | {
      readonly status: "env-file" | "passcode";
      readonly file: MatrixSecretsOutputFile;
    }
  | { readonly status: "not-a-file" }
  | {
      readonly status: "unwritable";
      /** The file's name, which may be blank. */
      readonly name: string;
      readonly problem: string;
    };

const unwritable = (name: string, problem: string): SecretFile => ({
  name,
  problem,
  status: "unwritable",
});

/** Base64 as the restore wrote it, unwrapped, or null when it is not. */
function decodeBase64(text: string): Uint8Array | null {
  const compact = text.replace(/\s+/gu, "");
  const bytes = Buffer.from(compact, "base64");
  // Buffer skips what is not base64; only a canonical encoding round trips.
  return bytes.toString("base64") === compact ? new Uint8Array(bytes) : null;
}

/** A `.env` document as its file: one `NAME=value` line per variable. */
function envFile(document: SecretDocument): SecretFile {
  const name = document.fields[ENV_FILE_NAME_FIELD] ?? "";
  if (!name.trim()) return unwritable(name, "the .env file has no file name");
  const lines: string[] = [];
  const problems: string[] = [];
  for (const row of document.rows) {
    const key = row[ENV_FILE_VARIABLE_KEY_FIELD] ?? "";
    const value = row[ENV_FILE_VARIABLE_VALUE_FIELD] ?? "";
    // A blank row, such as one the editor added and left empty.
    if (!key && !value) continue;
    const line = envFileLine({ key, value });
    if ("line" in line) lines.push(`${line.line}\n`);
    else problems.push(line.problem);
  }
  return problems.length > 0
    ? unwritable(name, problems.join("; "))
    : { file: { contents: lines.join(""), name }, status: "env-file" };
}

/** A passcode's `Contents` (decoded, for a binary file) as its file. */
function passcodeFile(document: SecretDocument): SecretFile {
  const contents = document.rows.find((row) => {
    const attribute = row[PASSCODE_ATTRIBUTE_NAME_FIELD];
    return (
      attribute === CONTENTS_ATTRIBUTE ||
      attribute === BASE64_CONTENTS_ATTRIBUTE
    );
  });
  if (!contents) return { status: "not-a-file" };
  const name = document.fields[PASSCODE_TITLE_FIELD] ?? "";
  if (!name.trim()) {
    return unwritable(name, "the passcode has no title to name its file");
  }
  const value = contents[PASSCODE_ATTRIBUTE_VALUE_FIELD] ?? "";
  if (contents[PASSCODE_ATTRIBUTE_NAME_FIELD] === CONTENTS_ATTRIBUTE) {
    return { file: { contents: value, name }, status: "passcode" };
  }
  const bytes = decodeBase64(value);
  return bytes
    ? { file: { contents: bytes, name }, status: "passcode" }
    : unwritable(name, `its ${BASE64_CONTENTS_ATTRIBUTE} is not base64`);
}

/** The file a document of an exported folder is written as, if any. */
export function secretFile(document: SecretDocument): SecretFile {
  if (document.kind === ENV_FILE_DOCUMENT_KIND) return envFile(document);
  if (document.kind === PASSCODE_DOCUMENT_KIND) return passcodeFile(document);
  return { status: "not-a-file" };
}
