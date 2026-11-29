import {
  formatIconId,
  normalizeIconId,
  type ParsedIconId,
  parseIconId,
} from "@tearleads/validators/iconId";
import { useIconCatalog } from "./iconCatalog";
import type { IconGlyph, IconGlyphProps } from "./iconGlyph";
import { type IconName, isIconName } from "./iconNames";
import type { IconPack } from "./iconPack";
import { useIconPacks } from "./iconPackContext";
import { findIconPack } from "./packs/installedIconPacks";

// Folder and document icons are stored as namespaced ids. `<pack>:<name>`
// names an icon from one pack's catalog and draws from that pack whichever
// pack is active; `theme:<name>` names a glyph in the theme vocabulary and
// follows the active pack, as system folders do. An id whose pack is not
// installed, or whose name the pack lacks, draws the caller's fallback.

const THEME_ICON_NAMESPACE = "theme";

/** A stored id for a theme glyph, which follows the active pack. */
export type ThemeIconId = `theme:${IconName}`;

export function themeIconId(name: IconName): ThemeIconId {
  return `theme:${name}`;
}

/** A stored icon value, normalized; null when unset or malformed. */
export function normalizeStoredIcon(value: unknown): string | null {
  return normalizeIconId(value);
}

const storedIconCache = new WeakMap<IconGlyph, Map<string, IconGlyph>>();

function CatalogIcon(props: {
  readonly Fallback: IconGlyph;
  readonly glyphProps: IconGlyphProps;
  readonly name: string;
  readonly pack: IconPack;
}) {
  const { Fallback, glyphProps, name, pack } = props;
  const state = useIconCatalog(pack);
  const entry =
    state.status === "ready" ? state.catalog.byName.get(name) : undefined;
  const Glyph = entry?.Glyph ?? Fallback;
  return <Glyph {...glyphProps} />;
}

function createStoredIcon(id: ParsedIconId, Fallback: IconGlyph): IconGlyph {
  const { name, namespace } = id;
  function StoredIcon(props: IconGlyphProps) {
    const { activePack, packs } = useIconPacks();
    if (namespace === THEME_ICON_NAMESPACE) {
      const Glyph = isIconName(name) ? activePack.glyphs[name] : Fallback;
      return <Glyph {...props} />;
    }
    const pack = findIconPack(packs, namespace);
    if (!pack?.catalog.has(name)) {
      return <Fallback {...props} />;
    }
    return (
      <CatalogIcon
        Fallback={Fallback}
        glyphProps={props}
        name={name}
        pack={pack}
      />
    );
  }
  StoredIcon.displayName = `StoredIcon(${namespace}:${name})`;
  return StoredIcon;
}

/**
 * The component drawing a stored icon id, or null when the value is not one.
 * `Fallback` draws while a catalog loads and whenever the id names an icon
 * nothing installed can draw. Components are cached per id and fallback so
 * callers can resolve during render.
 */
export function getStoredIconComponent(
  value: string | null | undefined,
  Fallback: IconGlyph,
): IconGlyph | null {
  const id = parseIconId(value);
  if (!id) {
    return null;
  }
  const key = formatIconId(id.namespace, id.name);
  let byId = storedIconCache.get(Fallback);
  if (!byId) {
    byId = new Map();
    storedIconCache.set(Fallback, byId);
  }
  const cached = byId.get(key);
  if (cached) {
    return cached;
  }
  const created = createStoredIcon(id, Fallback);
  byId.set(key, created);
  return created;
}
