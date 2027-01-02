/**
 * Presentation-only layout descriptors for structured documents.
 *
 * Persistence (Loro, Rust projectors, and `app-domain`) stays flat key-value
 * fields. Optional section groupings and wide/full span hints live strictly in
 * the UI layer so layouts can evolve — and new document types can be added —
 * without schema changes or migrations.
 */
export type StructuredFieldSpan = "wide" | "full";

export interface StructuredFieldSectionDefinition<Key extends string = string> {
  readonly fields: ReadonlyArray<Key>;
  readonly title: string;
}

export interface StructuredDocumentLayout<Key extends string = string> {
  readonly sections?: ReadonlyArray<StructuredFieldSectionDefinition<Key>>;
  readonly spans?: Readonly<Partial<Record<Key, StructuredFieldSpan>>>;
}

export interface ResolvedStructuredFieldSection<Item> {
  readonly items: ReadonlyArray<Item>;
  readonly title: string;
}

const UNASSIGNED_SECTION_TITLE = "Additional Details";

/**
 * Group rendered field items according to an optional UI-only section layout:
 * - Sections with no currently visible items (for example, variant fields that
 *   do not apply to the active policy or license type) are omitted.
 * - Any item whose key is not listed in `sections` is never dropped; it is
 *   placed in a trailing fallback section so adding a field to `app-domain`
 *   never silently hides it from the UI.
 */
export function groupStructuredItems<Key extends string, Item>(
  items: ReadonlyArray<Item>,
  getKey: (item: Item) => Key,
  sections: ReadonlyArray<StructuredFieldSectionDefinition<Key>> | undefined,
): ReadonlyArray<ResolvedStructuredFieldSection<Item>> | null {
  if (!sections || sections.length === 0) {
    return null;
  }

  const byKey = new Map<Key, Item>();
  for (const item of items) {
    byKey.set(getKey(item), item);
  }

  const placed = new Set<Key>();
  const resolved: ResolvedStructuredFieldSection<Item>[] = [];

  for (const section of sections) {
    const sectionItems: Item[] = [];
    for (const key of section.fields) {
      const item = byKey.get(key);
      if (item !== undefined && !placed.has(key)) {
        placed.add(key);
        sectionItems.push(item);
      }
    }
    if (sectionItems.length > 0) {
      resolved.push({ items: sectionItems, title: section.title });
    }
  }

  const remaining = items.filter((item) => !placed.has(getKey(item)));
  if (remaining.length > 0) {
    resolved.push({ items: remaining, title: UNASSIGNED_SECTION_TITLE });
  }

  return resolved.length > 0 ? resolved : null;
}

export function getStructuredFieldSpan<Key extends string>(
  layout: StructuredDocumentLayout<Key> | undefined,
  key: Key,
): StructuredFieldSpan | undefined {
  return layout?.spans?.[key];
}
