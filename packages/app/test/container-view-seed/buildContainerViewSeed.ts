import { CONTACT_PHOTOS } from "@tearleads/app-domain/document-types/contact/contactDocumentDefinition";
import type { EngineClient } from "@tearleads/client-sdk";
import { localAttachmentStorageKey } from "@tearleads/client-sdk/engine-workflows";
import {
  generateSigningSeedAndKeyPair,
  sha256Hex,
  toFingerprint,
} from "@tearleads/crypto";
import { createWasmTestEngineClient } from "../helpers/wasmTestEngine";

const AVATAR_SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="blue"/></svg>',
);

async function seedFixtureDocuments(
  client: EngineClient,
  folderId: string,
): Promise<void> {
  const avatarSha = await sha256Hex(AVATAR_SVG_BYTES);
  const avatarStorageKey = localAttachmentStorageKey(avatarSha);
  await client.dispatch({
    bytes: AVATAR_SVG_BYTES,
    method: "writeBlob",
    storageKey: avatarStorageKey,
  });

  const avatarSlotId = `${CONTACT_PHOTOS.slotId}:portrait`;
  for (const [index, kind, title] of [
    [0, "contact", "Ada Lovelace"],
    [1, "contact", "Grace Hopper"],
    [2, "note", "Meeting notes"],
    [3, "note", "Follow-up notes"],
  ] as const) {
    const localId = crypto.randomUUID();
    const documentId = crypto.randomUUID();
    if (kind === "contact") {
      const fields: Record<string, string> =
        index === 0
          ? {
              avatarPhotoSlotId: avatarSlotId,
              email: "ada@example.test",
              firstName: "Ada",
              lastName: "Lovelace",
            }
          : {
              email: "grace@example.test",
              firstName: "Grace",
              lastName: "Hopper",
            };
      await client.dispatch({
        method: "saveDocument",
        params: {
          ...(index === 0
            ? {
                attachments: [
                  {
                    byteLength: AVATAR_SVG_BYTES.byteLength,
                    contentSha256: avatarSha,
                    mimeType: "image/svg+xml",
                    name: "avatar.svg",
                    slotId: avatarSlotId,
                    storageKey: avatarStorageKey,
                  },
                ],
              }
            : {}),
          containerId: folderId,
          documentId,
          documentKind: "contact",
          fields,
          localId,
          text: "",
        },
      });
    } else {
      await client.dispatch({
        method: "saveDocument",
        params: {
          containerId: folderId,
          documentId,
          documentKind: "note",
          localId,
          text: `${title}\nExisting note content ${index}.`,
        },
      });
    }
  }

  await client.dispatch({
    method: "saveDocument",
    params: {
      containerId: folderId,
      documentKind: "note",
      localId: crypto.randomUUID(),
      text: "Offline draft\nNot yet synced.",
    },
  });
}

// Synthetic, already-registered document fixtures, not a sync/registration test.
// Documents start with canonical ids; production never assigns a remote id to a
// local draft. All edits, metadata and backup bytes use the real Rust engine.
async function buildContainerViewSeed(output: string) {
  // The browser restores this backup into the WASM engine, so the WASM engine
  // writes it.
  const client = await createWasmTestEngineClient({
    runtimePeerSeed: "container-view-seed-peer",
  });
  try {
    const signingKeyPair = generateSigningSeedAndKeyPair();
    const signingFingerprint = await toFingerprint(
      signingKeyPair.signingPublicKey,
    );
    const rootRes = await client.dispatch({
      method: "bootstrapLocalRootContainer",
    });
    if (rootRes.kind !== "localRootBootstrapped") {
      throw new Error("Fixture root container unavailable");
    }
    const folderId = crypto.randomUUID();
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Person dossier",
        effectiveAccessLevel: "admin",
        id: folderId,
        organizationId: "local",
        parentId: rootRes.result.containerId,
      },
    });
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Supporting files",
        effectiveAccessLevel: "admin",
        id: crypto.randomUUID(),
        organizationId: "local",
        parentId: folderId,
      },
    });

    await seedFixtureDocuments(client, folderId);

    const exported = await client.dispatch({
      method: "exportBackup",
      options: {
        databaseId: "container-view-browser",
        includeBlobs: true,
        password: "container-view-test-only",
        signingFingerprint,
      },
    });
    if (exported.kind !== "backupExported") {
      throw new Error("Fixture backup export failed");
    }
    await Bun.write(output, exported.result.bytes);
    return { folderId, rowCount: exported.result.rowCount };
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  const output = process.argv[2];
  if (!output) throw new Error("Expected output path");
  console.log(JSON.stringify(await buildContainerViewSeed(output)));
}
