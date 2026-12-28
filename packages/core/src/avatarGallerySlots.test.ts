import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AVATAR_GALLERY_SLOT_BY_KIND } from "./avatarGallerySlots";

const JSON_PATH = resolve(
  import.meta.dir,
  "../crates/tearleads-client/avatar-gallery-slots.json",
);
const TS_PATH = resolve(import.meta.dir, "avatarGallerySlots.ts");

function formatPropertyKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function renderAvatarGallerySlotsTs(
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const inlineUnion = `  ${entries.map(([kind]) => JSON.stringify(kind)).join(" | ")};`;
  const unionBody =
    inlineUnion.length <= 80
      ? inlineUnion
      : `${entries.map(([kind]) => `  | ${JSON.stringify(kind)}`).join("\n")};`;
  const entryLines = entries
    .map(
      ([kind, slot]) =>
        `  ${formatPropertyKey(kind)}: ${JSON.stringify(slot)},`,
    )
    .join("\n");
  return `// @generated from packages/core/crates/tearleads-client/avatar-gallery-slots.json
// Update with: UPDATE_AVATAR_GALLERY_SLOTS=1 bun test packages/core/src/avatarGallerySlots.test.ts

/** Document kinds that own a photo gallery whose chosen photo renders as an avatar. */
export type AvatarGalleryDocumentKind =
${unionBody}

/**
 * Single source of truth mapping each photo-gallery document kind to its
 * attachment slot prefix, synced with Rust's \`avatar_gallery_slot\` via
 * \`packages/core/crates/tearleads-client/avatar-gallery-slots.json\`.
 */
export const AVATAR_GALLERY_SLOT_BY_KIND: Readonly<
  Record<AvatarGalleryDocumentKind, string>
> = Object.freeze({
${entryLines}
});
`;
}

describe("avatarGallerySlots SSOT", () => {
  test("avatarGallerySlots.ts matches crates/tearleads-client/avatar-gallery-slots.json", () => {
    const parsed = JSON.parse(readFileSync(JSON_PATH, "utf8")) as Record<
      string,
      string
    >;
    const entries = Object.entries(parsed).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    expect(entries.length).toBeGreaterThan(0);

    const expectedTs = renderAvatarGallerySlotsTs(entries);
    const { UPDATE_AVATAR_GALLERY_SLOTS } = process.env;
    if (UPDATE_AVATAR_GALLERY_SLOTS === "1") {
      writeFileSync(TS_PATH, expectedTs, "utf8");
      expect(readFileSync(TS_PATH, "utf8")).toBe(expectedTs);
      return;
    }

    expect(readFileSync(TS_PATH, "utf8")).toBe(expectedTs);
    expect<Record<string, string>>({ ...AVATAR_GALLERY_SLOT_BY_KIND }).toEqual(
      parsed,
    );
  });
});
