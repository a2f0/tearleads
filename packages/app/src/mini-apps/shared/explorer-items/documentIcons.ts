import type { StoredDocumentKind } from "@tearleads/client-sdk";
import {
  type BundledIconComponent,
  getBundledIconComponent,
  normalizeBundledIconSlug,
} from "../../../components/icons/bundledIcons";
import { getDocumentTypeIcon } from "../../../document-types/registry";

export const DEFAULT_FALLBACK_DOCUMENT_ICON_SLUG = "file";

export interface ResolvedDocumentIcon {
  readonly Component: BundledIconComponent;
  readonly customIcon: string | null;
  readonly name: string;
}

const defaultIconSlugCache = new Map<StoredDocumentKind, string>();

export function getDocumentTypeDefaultIconSlug(
  kind: StoredDocumentKind,
): string {
  const cached = defaultIconSlugCache.get(kind);
  if (cached) {
    return cached;
  }

  const icon = getDocumentTypeIcon(kind);
  const displayName = icon.displayName ?? "";
  const baseName = displayName.endsWith("Icon")
    ? displayName.slice(0, -4)
    : displayName;
  let resolved = DEFAULT_FALLBACK_DOCUMENT_ICON_SLUG;
  if (baseName.length > 0) {
    const slug = baseName
      .split(/(?=[A-Z])/u)
      .map((word) => word.toLowerCase())
      .join("-");
    const normalized = normalizeBundledIconSlug(slug);
    if (normalized) {
      resolved = normalized;
    }
  }

  defaultIconSlugCache.set(kind, resolved);
  return resolved;
}

export function toSelectableDocumentIconSlug(
  documentKind: StoredDocumentKind,
  icon: string | null | undefined,
): string {
  return (
    normalizeBundledIconSlug(icon) ??
    getDocumentTypeDefaultIconSlug(documentKind)
  );
}

/**
 * Convert a chosen icon slug to the value stored in document metadata.
 * Selecting the document kind's default icon returns null so default icons
 * are never stored redundantly.
 */
export function toStoredDocumentIcon(
  documentKind: StoredDocumentKind,
  slug: string | null | undefined,
): string | null {
  const normalized = normalizeBundledIconSlug(slug);
  if (
    !normalized ||
    normalized === getDocumentTypeDefaultIconSlug(documentKind)
  ) {
    return null;
  }

  return normalized;
}

export function resolveDocumentIcon(params: {
  documentKind: StoredDocumentKind;
  icon?: string | null | undefined;
}): ResolvedDocumentIcon {
  const defaultIcon = getDocumentTypeIcon(params.documentKind);
  const defaultSlug = getDocumentTypeDefaultIconSlug(params.documentKind);
  const normalized = normalizeBundledIconSlug(params.icon);
  if (normalized && normalized !== defaultSlug) {
    const Component = getBundledIconComponent(normalized, defaultIcon);
    if (Component) {
      return {
        Component,
        customIcon: normalized,
        name: normalized,
      };
    }
  }

  return {
    Component: defaultIcon,
    customIcon: null,
    name: params.documentKind,
  };
}
