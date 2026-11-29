import type { StoredDocumentKind } from "@tearleads/client-sdk";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import {
  getStoredIconComponent,
  normalizeStoredIcon,
} from "../../../components/icons/storedIcon";
import { getDocumentTypeIcon } from "../../../document-types/registry";

export interface ResolvedDocumentIcon {
  readonly Component: IconGlyph;
  /** The stored icon id, or null when the document shows its kind's icon. */
  readonly customIcon: string | null;
  /** What draws: the stored id, or the document kind. */
  readonly name: string;
}

// A document stores a namespaced icon id (see components/icons/storedIcon),
// or nothing for its kind's themed icon, which also draws while a picked
// icon's catalog loads or when nothing installed can draw it.
export function resolveDocumentIcon(params: {
  documentKind: StoredDocumentKind;
  icon?: string | null | undefined;
}): ResolvedDocumentIcon {
  const DefaultGlyph = getDocumentTypeIcon(params.documentKind);
  const customIcon = normalizeStoredIcon(params.icon);
  const Stored = getStoredIconComponent(customIcon, DefaultGlyph);
  if (customIcon && Stored) {
    return { Component: Stored, customIcon, name: customIcon };
  }
  return {
    Component: DefaultGlyph,
    customIcon: null,
    name: params.documentKind,
  };
}
