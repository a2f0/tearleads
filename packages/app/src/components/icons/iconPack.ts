import type { IconGlyph } from "./iconGlyph";
import type { IconName } from "./iconNames";

/** One icon a user can pick from a pack's catalog. */
export interface IconCatalogEntry {
  readonly Glyph: IconGlyph;
  readonly label: string;
  /** The entry's name within its pack: the part of its id after `<pack>:`. */
  readonly name: string;
  /** Lowercase text the picker's search matches against. */
  readonly searchText: string;
}

/** The icons a pack offers for users to pick, loaded on first use. */
export interface IconPackCatalog {
  /**
   * Whether `name` is in the catalog, answered without loading it, so a
   * stored icon id can be validated before the picker opens.
   */
  readonly has: (name: string) => boolean;
  readonly load: () => Promise<readonly IconCatalogEntry[]>;
}

/**
 * A set of glyphs the app can draw with: the theme vocabulary, so the pack can
 * be the active icon theme, and a catalog of icons users pick for folders and
 * documents. The pack's id is the namespace of the icon ids it draws
 * (`<id>:<name>`), so a picked icon keeps naming its pack whichever pack is
 * active.
 *
 * Installing a pack: build one (see packs/phosphor/phosphorPack.ts) and add it
 * to INSTALLED_ICON_PACKS; Settings offers the choice once two are installed.
 */
export interface IconPack {
  readonly catalog: IconPackCatalog;
  readonly glyphs: Readonly<Record<IconName, IconGlyph>>;
  /** The namespace of the pack's icon ids; never `theme`, which is reserved. */
  readonly id: string;
  /** The pack's name, as the Settings picker lists it. */
  readonly label: string;
}
