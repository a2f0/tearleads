import type { BlobBytes } from "@tearleads/client-sdk";
import { toFingerprint } from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { SeedContact, SeedFolder, SeedSpec } from "./seedTypes";
import { validateSeedSpec } from "./validateSeedSpec";

const utf8Encoder = new TextEncoder();

export type { SeedFolder, SeedSpec } from "./seedTypes";
export type ContinuityAssetReader = (
  relativePath: string,
) => Promise<BlobBytes>;

export interface ContinuityAssets {
  readonly datasetSha256: string;
  readonly expectationsSha256: string;
  readonly readAttachment: (name: string) => Promise<BlobBytes>;
  readonly seedSha256: string;
  readonly spec: SeedSpec;
}

export function seedDigest(bytes: string | Uint8Array): Promise<string> {
  return toFingerprint(
    typeof bytes === "string" ? utf8Encoder.encode(bytes) : bytes,
  );
}

function collectContactAttachmentNames(
  contact: SeedContact,
  out: Set<string>,
): void {
  if (contact.avatar) out.add(contact.avatar.file);
  for (const photo of contact.photos ?? []) {
    out.add(photo.file);
  }
}

function addAttachmentList(
  items:
    | readonly { readonly attachments?: readonly { readonly file: string }[] }[]
    | undefined,
  out: Set<string>,
): void {
  for (const item of items ?? []) {
    for (const att of item.attachments ?? []) out.add(att.file);
  }
}

function collectFolderAttachmentNames(
  folders: readonly SeedFolder[],
  out: Set<string>,
): void {
  for (const folder of folders) {
    addAttachmentList(folder.notes, out);
    addAttachmentList(folder.files, out);
    collectFolderAttachmentNames(folder.folders ?? [], out);
  }
}

/**
 * Collects every attachment filename referenced anywhere in `spec` (including
 * owner, contact galleries, note attachments, nested folders, trash, and
 * external shares) in deterministic order matching Rust `load_continuity_assets`.
 */
export function collectContinuityAttachmentNames(spec: SeedSpec): Set<string> {
  const out = new Set<string>();
  if (spec.owner) collectContactAttachmentNames(spec.owner, out);
  for (const contact of spec.contacts ?? []) {
    collectContactAttachmentNames(contact, out);
  }
  addAttachmentList(spec.notes, out);
  addAttachmentList(spec.files, out);
  collectFolderAttachmentNames(spec.folders ?? [], out);
  addAttachmentList(spec.trash?.notes, out);
  addAttachmentList(spec.trash?.files, out);
  for (const share of spec.externalShares ?? []) {
    for (const folder of share.folders) {
      addAttachmentList(folder.notes, out);
      addAttachmentList(folder.files, out);
    }
  }
  return out;
}

/**
 * Loads and verifies the Continuity dataset manifest, seed specification,
 * attachment digests, and expectations from any byte reader (`node:fs` in the
 * CLI, same-origin `fetch` in the browser).
 */
export async function loadContinuityAssetsFromReader(
  readPath: ContinuityAssetReader,
): Promise<ContinuityAssets> {
  const manifestBytes = await readPath("manifest.json");
  const manifest: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
  const { files } = isPlainObject(manifest) ? manifest : {};
  if (!Array.isArray(files) || !files.every(isPlainObject)) {
    throw new Error("Invalid Continuity manifest file list");
  }
  const read = async (name: string): Promise<BlobBytes> => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(name)) {
      throw new Error(`Invalid seed asset name: ${name}`);
    }
    const entries = files.filter(({ path }) => path === `tearleads/${name}`);
    const { bytes: expectedBytes, sha256 } = entries[0] ?? {};
    const bytes = await readPath(`tearleads/${name}`);
    if (
      entries.length !== 1 ||
      expectedBytes !== bytes.length ||
      sha256 !== (await seedDigest(bytes))
    ) {
      throw new Error(`Continuity manifest mismatch: ${name}`);
    }
    return bytes;
  };
  const seedBytes = await read("seed.json");
  const spec: unknown = JSON.parse(new TextDecoder().decode(seedBytes));
  validateSeedSpec(spec);
  const attachmentNames = collectContinuityAttachmentNames(spec);
  const seedSha256 = await seedDigest(seedBytes);
  const digests = [seedSha256];
  for (const name of attachmentNames) {
    digests.push(await seedDigest(await read(name)));
  }
  const expectations = await read("expectations.json");
  return {
    spec,
    readAttachment: read,
    seedSha256,
    datasetSha256: await seedDigest(JSON.stringify(digests)),
    expectationsSha256: await seedDigest(expectations),
  };
}
