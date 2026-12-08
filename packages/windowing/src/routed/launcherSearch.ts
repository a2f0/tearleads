import type { RoutedPaneNavItem } from "./routedPaneNavItems";

// Case- and accent-insensitive, so "nö" finds "Notes" and "NOTES" alike. The
// lowercasing ignores the host locale, which under Turkish would fold "I" to a
// dotless "ı" that an "i" never finds.
function foldSearchText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

// 0: the name starts with the query; 1: it appears at the start of a later
// word ("notes p" in "Audio Notes Pro"); 2: only inside a word; null: no match.
function matchRank(text: string, query: string): number | null {
  const folded = foldSearchText(text);
  let index = folded.indexOf(query);
  if (index < 0) return null;
  if (index === 0) return 0;
  while (index > 0) {
    if (!WORD_CHARACTER.test(folded.charAt(index - 1))) return 1;
    index = folded.indexOf(query, index + 1);
  }
  return 2;
}

/**
 * The launcher entries a typed query finds, best match first: the label, or
 * the app's title when its label differs (an app labeled "People" is still
 * found as "Contacts"). Entries of equal rank keep the launcher's order. An
 * empty query returns every entry.
 */
export function searchLauncherNavItems(
  items: ReadonlyArray<RoutedPaneNavItem>,
  query: string,
): ReadonlyArray<RoutedPaneNavItem> {
  const folded = foldSearchText(query);
  if (folded === "") return items;
  return items
    .flatMap((item, order) => {
      const ranks = [item.label, item.title]
        .map((text) => matchRank(text, folded))
        .filter((rank) => rank !== null);
      return ranks.length > 0
        ? [{ item, order, rank: Math.min(...ranks) }]
        : [];
    })
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map(({ item }) => item);
}
