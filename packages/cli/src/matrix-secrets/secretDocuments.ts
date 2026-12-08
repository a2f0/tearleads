import {
  PASSCODE_ATTRIBUTE_NAME_FIELD,
  PASSCODE_ATTRIBUTE_PROTECTED,
  PASSCODE_ATTRIBUTE_PROTECTED_FIELD,
  PASSCODE_ATTRIBUTE_VALUE_FIELD,
  PASSCODE_DOCUMENT_KIND,
  type PasscodeDocumentFields,
} from "@tearleads/app-domain/passcode";
import {
  ENV_FILE_DOCUMENT_KIND,
  ENV_FILE_NAME_FIELD,
  ENV_FILE_VARIABLE_KEY_FIELD,
  ENV_FILE_VARIABLE_VALUE_FIELD,
  parseEnvFileText,
} from "@tearleads/client-sdk";
import type {
  MatrixSecretsFile,
  MatrixSecretsTextFile,
} from "@tearleads/matrix-secrets";
import type { RestoreDocument } from "../restoreDocuments";

/** The passcode attribute holding a text file's contents. */
export const CONTENTS_ATTRIBUTE = "Contents";
/** The passcode attribute holding a binary file's contents, as base64. */
export const BASE64_CONTENTS_ATTRIBUTE = "Contents (base64)";

/** A `.env` file's lines that its document has no place for. */
export interface EnvLinesLeftOut {
  readonly comments: number;
  /** Lines that are not `NAME=value`, which the app's parser drops too. */
  readonly other: number;
}

export function envLinesLeftOut(text: string): EnvLinesLeftOut {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const comments = lines.filter((line) => line.startsWith("#")).length;
  return {
    comments,
    other: lines.length - comments - parseEnvFileText(text).length,
  };
}

/** A `.env` file as the app's `.env` document: one row per variable. */
function envFileDocument(
  file: MatrixSecretsTextFile,
): Omit<RestoreDocument, "folderId"> {
  return {
    fields: { [ENV_FILE_NAME_FIELD]: file.name },
    kind: ENV_FILE_DOCUMENT_KIND,
    rows: parseEnvFileText(file.text).map((variable) => ({
      [ENV_FILE_VARIABLE_KEY_FIELD]: variable.key,
      [ENV_FILE_VARIABLE_VALUE_FIELD]: variable.value,
    })),
    sourceId: file.path,
  };
}

/**
 * Any other file as a passcode named after it, its contents (base64 for a
 * binary file) one protected attribute: masked until revealed and never
 * indexed for search, like a password.
 */
function filePasscode(
  file: MatrixSecretsFile,
): Omit<RestoreDocument, "folderId"> {
  const fields = {
    sourceId: `matrix-secrets:${file.path}`,
    sourceModifiedAt: file.modifiedAt,
    title: file.name,
  } satisfies Partial<PasscodeDocumentFields>;
  const [name, value] =
    file.kind === "binary"
      ? [BASE64_CONTENTS_ATTRIBUTE, Buffer.from(file.bytes).toString("base64")]
      : [CONTENTS_ATTRIBUTE, file.text];
  return {
    fields,
    kind: PASSCODE_DOCUMENT_KIND,
    rows: [
      {
        [PASSCODE_ATTRIBUTE_NAME_FIELD]: name,
        [PASSCODE_ATTRIBUTE_PROTECTED_FIELD]: PASSCODE_ATTRIBUTE_PROTECTED,
        [PASSCODE_ATTRIBUTE_VALUE_FIELD]: value,
      },
    ],
    sourceId: file.path,
  };
}

/** The document a file of the matrix-secrets folder is restored as. */
export function secretDocument(
  folderId: string,
  file: MatrixSecretsFile,
): RestoreDocument {
  const document =
    file.kind === "env" ? envFileDocument(file) : filePasscode(file);
  return { ...document, folderId };
}
