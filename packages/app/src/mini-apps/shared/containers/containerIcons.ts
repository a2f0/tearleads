import type { IconGlyph } from "../../../components/icons/iconGlyph";
import {
  getStoredIconComponent,
  normalizeStoredIcon,
} from "../../../components/icons/storedIcon";
import {
  FolderIcon,
  FolderOpenIcon,
} from "../../../components/icons/themedIcons";

export interface ResolvedContainerIcon {
  readonly Component: IconGlyph;
  /** The stored icon id, or null when the container shows the default. */
  readonly containerIcon: string | null;
  /** What draws: the stored id, or the default folder glyph's theme name. */
  readonly name: string;
}

// A container stores a namespaced icon id (see components/icons/storedIcon),
// or null for the theme's folder. An id nothing installed can draw falls back
// to the folder too, open or closed, but stays stored so the picker can offer
// a reset.
export function getContainerIcon(params: {
  icon: string | null | undefined;
  isOpen: boolean;
}): ResolvedContainerIcon {
  const DefaultGlyph = params.isOpen ? FolderOpenIcon : FolderIcon;
  const containerIcon = normalizeStoredIcon(params.icon);
  const Stored = getStoredIconComponent(containerIcon, DefaultGlyph);
  if (containerIcon && Stored) {
    return { Component: Stored, containerIcon, name: containerIcon };
  }
  return {
    Component: DefaultGlyph,
    containerIcon: null,
    name: DefaultGlyph.iconName,
  };
}
