import { AUDIO_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/audio/audioDocumentDefinition";
import { ENV_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/env-file/envFileDocumentDefinition";
import { GENERIC_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/generic-file/genericFileDocumentDefinition";
import { IMAGE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/image/imageDocumentDefinition";
import { JSON_FILE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/json-file/jsonFileDocumentDefinition";
import { APP_DEFAULT_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/note/noteDocumentDefinition";
import { PDF_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/pdf/pdfDocumentDefinition";
import { inferFileMimeType } from "@tearleads/app-domain/document-types/shared/fileMimeType";
import { VIDEO_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/video/videoDocumentDefinition";
import { getRustDocumentProjectorClient } from "@tearleads/app-domain/utils/rustViewModels";
import type {
  DocumentAttachmentUpload,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import {
  ENV_FILE_VARIABLE_KEY_FIELD,
  ENV_FILE_VARIABLE_VALUE_FIELD,
  parseEnvFileText,
} from "@tearleads/client-sdk";

export const TEXT_FILE_IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const BINARY_FILE_IMPORT_MAX_BYTES = 1024 * 1024 * 1024;
const IMAGE_DIMENSION_PROBE_MAX_BYTES = 5 * 1024 * 1024;

interface DocumentFileImportResult {
  attachment: DocumentAttachmentUpload | null;
  documentKind: StoredDocumentKind;
  initialText: string;
  // Rows seeded into the document's first-class row list after creation (e.g. a
  // .env file's parsed variables). Each entry is one row's field map.
  rows?: ReadonlyArray<Readonly<Record<string, string>>>;
  structuredFields: Readonly<Record<string, string>>;
}

interface DocumentFileImporter {
  documentKind: StoredDocumentKind;
  importFile: (file: File) => Promise<DocumentFileImportResult>;
  maxByteLength: number;
}

function formatSourceLastModified(lastModified: number): string {
  if (!Number.isFinite(lastModified) || lastModified <= 0) {
    return "";
  }

  try {
    return new Date(lastModified).toISOString();
  } catch {
    return "";
  }
}

function createCommonMetadata(file: File): Record<string, string> {
  return {
    byteLength: String(file.size),
    fileName: file.name,
    mimeType: inferFileMimeType(file),
    sourceLastModified: formatSourceLastModified(file.lastModified),
  };
}

function readSvgDimension(
  source: string,
  attribute: "height" | "width",
): string {
  const match = source.match(
    new RegExp(`\\b${attribute}\\s*=\\s*["']([^"']+)["']`, "iu"),
  );
  return match?.[1]?.trim() ?? "";
}

function readSvgViewBoxDimensions(source: string): {
  height: string;
  width: string;
} {
  const match = source.match(/\bviewBox\s*=\s*["']([^"']+)["']/iu);
  const parts = match?.[1]?.trim().split(/\s+/u) ?? [];
  return {
    height: parts[3] ?? "",
    width: parts[2] ?? "",
  };
}

function readSvgOpeningTag(source: string): string {
  const sourceWithoutComments = source.replaceAll(/<!--[\s\S]*?-->/gu, "");
  return sourceWithoutComments.match(/<svg\b[^>]*>/iu)?.[0] ?? "";
}

async function readImageDimensions(
  file: File,
): Promise<Record<string, string>> {
  if (file.size > IMAGE_DIMENSION_PROBE_MAX_BYTES) {
    return {};
  }

  if (inferFileMimeType(file) === "image/svg+xml") {
    try {
      const source = await file.text();
      const svgTag = readSvgOpeningTag(source);
      const viewBoxDimensions = readSvgViewBoxDimensions(svgTag);
      return {
        height: readSvgDimension(svgTag, "height") || viewBoxDimensions.height,
        width: readSvgDimension(svgTag, "width") || viewBoxDimensions.width,
      };
    } catch {
      return {};
    }
  }

  if (typeof createImageBitmap !== "function") {
    return {};
  }

  try {
    const bitmap = await createImageBitmap(file);
    try {
      return {
        height: String(bitmap.height),
        width: String(bitmap.width),
      };
    } finally {
      bitmap.close();
    }
  } catch {
    return {};
  }
}

async function readAttachmentUpload(
  file: File,
): Promise<DocumentAttachmentUpload> {
  const mimeType = inferFileMimeType(file);
  return {
    bytes: file,
    mimeType: mimeType.length > 0 ? mimeType : null,
    name: file.name,
  };
}

const noteFileImporter: DocumentFileImporter = {
  documentKind: APP_DEFAULT_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: null,
    documentKind: APP_DEFAULT_DOCUMENT_KIND,
    initialText: await file.text(),
    structuredFields: {},
  }),
  maxByteLength: TEXT_FILE_IMPORT_MAX_BYTES,
};

const envFileImporter: DocumentFileImporter = {
  documentKind: ENV_FILE_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: null,
    documentKind: ENV_FILE_DOCUMENT_KIND,
    initialText: "",
    rows: parseEnvFileText(await file.text()).map((variable) => ({
      [ENV_FILE_VARIABLE_KEY_FIELD]: variable.key,
      [ENV_FILE_VARIABLE_VALUE_FIELD]: variable.value,
    })),
    structuredFields: {
      fileName: file.name,
    },
  }),
  maxByteLength: TEXT_FILE_IMPORT_MAX_BYTES,
};

const jsonFileImporter: DocumentFileImporter = {
  documentKind: JSON_FILE_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: null,
    documentKind: JSON_FILE_DOCUMENT_KIND,
    initialText: await file.text(),
    structuredFields: {
      fileName: file.name,
    },
  }),
  maxByteLength: TEXT_FILE_IMPORT_MAX_BYTES,
};

const imageFileImporter: DocumentFileImporter = {
  documentKind: IMAGE_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: await readAttachmentUpload(file),
    documentKind: IMAGE_DOCUMENT_KIND,
    initialText: "",
    structuredFields: {
      ...createCommonMetadata(file),
      ...(await readImageDimensions(file)),
    },
  }),
  maxByteLength: BINARY_FILE_IMPORT_MAX_BYTES,
};

const audioFileImporter: DocumentFileImporter = {
  documentKind: AUDIO_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: await readAttachmentUpload(file),
    documentKind: AUDIO_DOCUMENT_KIND,
    initialText: "",
    structuredFields: {
      ...createCommonMetadata(file),
      durationMs: "",
    },
  }),
  maxByteLength: BINARY_FILE_IMPORT_MAX_BYTES,
};

const videoFileImporter: DocumentFileImporter = {
  documentKind: VIDEO_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: await readAttachmentUpload(file),
    documentKind: VIDEO_DOCUMENT_KIND,
    initialText: "",
    structuredFields: {
      ...createCommonMetadata(file),
      durationMs: "",
      height: "",
      width: "",
    },
  }),
  maxByteLength: BINARY_FILE_IMPORT_MAX_BYTES,
};

const pdfFileImporter: DocumentFileImporter = {
  documentKind: PDF_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: await readAttachmentUpload(file),
    documentKind: PDF_DOCUMENT_KIND,
    initialText: "",
    structuredFields: {
      ...createCommonMetadata(file),
      pageCount: "",
    },
  }),
  maxByteLength: BINARY_FILE_IMPORT_MAX_BYTES,
};

const genericFileImporter: DocumentFileImporter = {
  documentKind: GENERIC_FILE_DOCUMENT_KIND,
  importFile: async (file) => ({
    attachment: await readAttachmentUpload(file),
    documentKind: GENERIC_FILE_DOCUMENT_KIND,
    initialText: "",
    structuredFields: createCommonMetadata(file),
  }),
  maxByteLength: BINARY_FILE_IMPORT_MAX_BYTES,
};

const IMPORTER_BY_KIND = new Map<string, DocumentFileImporter>([
  [APP_DEFAULT_DOCUMENT_KIND, noteFileImporter],
  [ENV_FILE_DOCUMENT_KIND, envFileImporter],
  [JSON_FILE_DOCUMENT_KIND, jsonFileImporter],
  [IMAGE_DOCUMENT_KIND, imageFileImporter],
  [AUDIO_DOCUMENT_KIND, audioFileImporter],
  [VIDEO_DOCUMENT_KIND, videoFileImporter],
  [PDF_DOCUMENT_KIND, pdfFileImporter],
  [GENERIC_FILE_DOCUMENT_KIND, genericFileImporter],
]);

export function getDocumentFileImporter(file: File): DocumentFileImporter {
  const { documentKind } =
    getRustDocumentProjectorClient().classifyDocumentFileImport({
      declaredMimeType: file.type,
      fileName: file.name,
    });
  return IMPORTER_BY_KIND.get(documentKind) ?? genericFileImporter;
}
