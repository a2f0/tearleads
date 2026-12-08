import type { ContinuityAssetReader } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { createIdentitySeedPhrase, sha256Hex } from "@tearleads/crypto";

/** A small Continuity dataset: one contact, two Family folders, one group. */
export function syntheticContinuitySpec() {
  return {
    contacts: [
      {
        fields: { firstName: "Elena", lastName: "Vance" },
        id: "elena",
      },
    ],
    folders: [
      {
        grants: [{ access: "write", group: "Family" }],
        name: "Family",
        notes: [{ text: "Family Plan\nGrocery list and weekend schedule." }],
      },
      {
        grants: [{ access: "read", group: "Family" }],
        name: "Family Archive",
        notes: [{ text: "Archive Note\nSaved reference notes." }],
      },
    ],
    groups: [{ members: ["elena"], name: "Family" }],
    identitySeedPhrase: createIdentitySeedPhrase(),
    notes: [{ text: "Welcome Note\nSeeded in the browser." }],
    schemaVersion: 8,
  };
}

/** Serves `seedSpec` as a verified Continuity asset bundle. */
export function createSyntheticContinuityReader(
  seedSpec: object = syntheticContinuitySpec(),
): ContinuityAssetReader {
  const encoder = new TextEncoder();

  const files: Record<string, Uint8Array<ArrayBuffer>> = {
    "tearleads/expectations.json": new Uint8Array(
      encoder.encode(JSON.stringify({})),
    ),
    "tearleads/seed.json": new Uint8Array(
      encoder.encode(JSON.stringify(seedSpec)),
    ),
  };
  const manifest = {
    files: Object.entries(files).map(([path, bytes]) => ({
      bytes: bytes.length,
      path,
      sha256: sha256Hex(bytes),
    })),
  };
  files["manifest.json"] = new Uint8Array(
    encoder.encode(JSON.stringify(manifest)),
  );

  return async (relativePath) => {
    const bytes = files[relativePath];
    if (!bytes) {
      throw new Error(`Missing synthetic Continuity asset: ${relativePath}`);
    }
    return new Uint8Array(bytes);
  };
}
