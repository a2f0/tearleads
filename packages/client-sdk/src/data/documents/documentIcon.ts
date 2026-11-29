import type { StructuredDocumentShape } from "./documentKinds";

const DOCUMENT_METADATA_MAP_KEY = "metadata";
const DOCUMENT_ICON_KEY = "icon";

export function normalizeStoredDocumentIcon(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

export function readStoredDocumentIcon(
  doc: StructuredDocumentShape,
): string | null {
  return normalizeStoredDocumentIcon(
    doc.getMap(DOCUMENT_METADATA_MAP_KEY).get(DOCUMENT_ICON_KEY),
  );
}

export function writeStoredDocumentIcon(
  doc: StructuredDocumentShape,
  icon: string | null,
): boolean {
  const metadata = doc.getMap(DOCUMENT_METADATA_MAP_KEY);
  const currentRaw = metadata.get(DOCUMENT_ICON_KEY);
  const nextIcon = normalizeStoredDocumentIcon(icon);
  if (nextIcon === null) {
    if (currentRaw === undefined) {
      return false;
    }

    metadata.delete(DOCUMENT_ICON_KEY);
    return true;
  }

  if (currentRaw === nextIcon) {
    return false;
  }

  metadata.set(DOCUMENT_ICON_KEY, nextIcon);
  return true;
}
