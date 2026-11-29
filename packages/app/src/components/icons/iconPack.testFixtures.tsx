import type { IconGlyph } from "./iconGlyph";
import { ICON_NAMES, type IconName } from "./iconNames";
import type { IconPack } from "./iconPack";

// A glyph that records which pack drew it and as what, so a test can tell
// packs apart in the rendered SVG.
function markerGlyph(packId: string, name: string): IconGlyph {
  return function MarkerGlyph({ className, size }) {
    return (
      <svg
        aria-hidden="true"
        className={className}
        data-glyph={name}
        data-pack={packId}
        width={size}
      />
    );
  };
}

/**
 * A second pack for tests: every theme glyph drawn as a marker, and a
 * two-icon catalog (`spark`, `comet`) that loads on demand.
 */
export function createTestIconPack(id = "test"): IconPack {
  const glyphs = Object.fromEntries(
    ICON_NAMES.map((name) => [name, markerGlyph(id, name)]),
  ) as Record<IconName, IconGlyph>;
  const catalogNames = ["spark", "comet"];
  return {
    catalog: {
      has: (name) => catalogNames.includes(name),
      load: async () =>
        catalogNames.map((name) => ({
          Glyph: markerGlyph(id, `catalog:${name}`),
          label: name.charAt(0).toUpperCase() + name.slice(1),
          name,
          searchText: name,
        })),
    },
    glyphs,
    id,
    label: `Test pack (${id})`,
  };
}
