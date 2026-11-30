import { normalizeIconId } from "@tearleads/validators/iconId";
import type { StructuredDocumentShape } from "./documentKinds";

const DOCUMENT_METADATA_MAP_KEY = "metadata";
const DOCUMENT_ICON_KEY = "icon";

/**
 * A document's custom icon is a namespaced icon id (`phosphor:rocket-launch`);
 * the app decides what each namespace draws. Anything else reads as unset.
 */
export function normalizeStoredDocumentIcon(value: unknown): string | null {
  return normalizeIconId(value);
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
