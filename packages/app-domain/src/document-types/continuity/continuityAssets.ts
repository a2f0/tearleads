import type { BlobBytes } from "@tearleads/client-sdk";
import { toFingerprint } from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { SeedSpec } from "./seedTypes";
import { validateSeedSpec } from "./validateSeedSpec";

const utf8Encoder = new TextEncoder();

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
  const attachmentNames = new Set([
    ...(spec.contacts ?? []).flatMap((contact) =>
      contact.avatar ? [contact.avatar.file] : [],
    ),
    ...(spec.files ?? []).flatMap((file) =>
      file.attachments.map((attachment) => attachment.file),
    ),
    ...(spec.folders ?? []).flatMap((folder) =>
      (folder.files ?? []).flatMap((file) =>
        file.attachments.map((attachment) => attachment.file),
      ),
    ),
  ]);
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
