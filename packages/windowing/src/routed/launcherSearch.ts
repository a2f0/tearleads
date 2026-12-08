import type { RoutedPaneNavItem } from "./routedPaneNavItems";

// Case- and accent-insensitive, so "nö" finds "Notes" and "NOTES" alike.
function foldSearchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase()
    .trim();
}

// 0: the name starts with the query; 1: a later word does; 2: it appears
// inside a word; null: no match.
function matchRank(text: string, query: string): number | null {
  const folded = foldSearchText(text);
  const index = folded.indexOf(query);
  if (index < 0) return null;
  if (index === 0) return 0;
  const wordStart = folded
    .split(/[^\p{L}\p{N}]+/u)
    .some((word) => word.startsWith(query));
  return wordStart ? 1 : 2;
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
