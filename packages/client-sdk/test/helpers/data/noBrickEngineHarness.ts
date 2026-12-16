import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createEngineWasmHost,
  type EngineWasmSqliteDatabase,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import {
  computeDocumentContentKeyTargetHash,
  type ReferencedPrincipalHead,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { NoBrickOutcome } from "@tearleads/test-utils";
import {
  buildContainerKekJson,
  bundleJson,
  type ContainerLevelMeta,
  type DocumentAnchor,
  NO_BRICK_LOCAL_DOC_ID,
  type NoBrickSigner,
} from "./noBrickManifestFixtures";

export {
  type ContainerLevelMeta,
  createAlignedPolicySigner,
  createChildContainerFixture,
  createContainerManifestFixture,
  createContainerMaterialId,
  createContainerSuccessor,
  createDocumentAnchor,
  createNoBrickSigner,
  type DocumentAnchor,
  grantUserOnContainer,
  NO_BRICK_ORG_ID,
  type NoBrickSigner,
  referencedGroupHead,
} from "./noBrickManifestFixtures";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

function toSqliteBinding(
  value: unknown,
): string | number | bigint | Uint8Array | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value ?? null;
  }
  throw new TypeError(
    `Unsupported SQLite binding value of type ${typeof value}`,
  );
}

function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  let lastChanges = 0;
  let totalChanges = 0;
  return {
    exec(sql, options) {
      const stmt = db.query(sql);
      const rawBindings = (options?.bind ?? []).map(toSqliteBinding);
      if (stmt.columnNames.length > 0) {
        if (options?.columnNames) {
          options.columnNames.push(...stmt.columnNames);
        }
        const rows = stmt.values(...rawBindings);
        if (options?.resultRows) {
          for (const row of rows) {
            options.resultRows.push(Array.from(row));
          }
        }
        lastChanges = 0;
      } else {
        const res = stmt.run(...rawBindings);
        lastChanges = Number(res.changes);
        totalChanges += lastChanges;
      }
    },
    changes(total) {
      return total ? totalChanges : lastChanges;
    },
  };
}

export interface VerificationResult {
  readonly outcome: NoBrickOutcome;
  readonly incidentCode: string | null;
  readonly laneError: string | null;
}

export interface NoBrickEngineDevice {
  readonly close: () => void;
  readonly verifyServedPath: (input: {
    readonly levels: readonly ContainerLevelMeta[];
    readonly allBundles: readonly VerifiedContainerAccessManifest[];
    readonly groupHeadsById?: ReadonlyMap<string, ReferencedPrincipalHead>;
    readonly groupPolicyBundles?: ReadonlyMap<
      string,
      Readonly<Record<string, unknown>>
    >;
    readonly groupHistoricalEnvelopes?: ReadonlyMap<
      string,
      Readonly<Record<string, unknown>>
    >;
  }) => Promise<VerificationResult>;
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    body: new TextEncoder().encode(JSON.stringify(payload)),
    headers: [{ name: "content-type", value: "application/json" }],
    status,
  };
}

export function createNoBrickEngineDevice(input: {
  readonly anchor: DocumentAnchor;
  readonly signers: readonly NoBrickSigner[];
  readonly author: NoBrickSigner;
}): NoBrickEngineDevice {
  const db = new Database(":memory:");
  let nowMs = 1_700_000_000_000;
  const host = createEngineWasmHost({
    blobs: {
      deleteBlob: () => undefined,
      readBlob: () => null,
      writeBlob: () => undefined,
    },
    database: createBunSqliteAdapter(db),
    nowMs: () => nowMs,
    wasmModule: new Uint8Array(readFileSync(ENGINE_WASM_PATH)),
  });
  host.migrateSchema();
  db.query(
    `INSERT INTO "documents" (
      app_kind, local_id, document_id, snapshot_end_version, updated_at
    ) VALUES ('documents', ?1, ?2, 'v1', '2026-04-25T12:00:00.000Z')`,
  ).run(NO_BRICK_LOCAL_DOC_ID, input.anchor.documentId);
  host.syncInit({
    apiOrigin: "https://api.example.test",
    deviceId: "device-1",
    userId: input.author.userId,
  });
  host.syncSetOnline(false);
  host.syncSetSession({
    issuedAtMs: nowMs,
    token: "tok-nobrick",
    userId: input.author.userId,
  });
  const signerPublicKeys = input.signers.flatMap((s) => {
    const publicKeyBase64 = bytesToBase64(s.keyPair.signingPublicKey);
    return [
      {
        deviceId: "device-1",
        keyFingerprint: s.signingFingerprint,
        publicKeyBase64,
        userId: s.userId,
      },
      {
        deviceId: "root",
        keyFingerprint: s.signingFingerprint,
        publicKeyBase64,
        userId: s.userId,
      },
    ];
  });
  host.syncInstallCredentials({
    author: {
      organizationId: input.anchor.organizationId,
      signerDeviceId: "device-1",
      signerPublicKeyBase64: bytesToBase64(
        input.author.keyPair.signingPublicKey,
      ),
      signerSecretKeyBase64: bytesToBase64(
        input.author.keyPair.signingPrivateKey,
      ),
      signerUserId: input.author.userId,
    },
    signerPublicKeys,
  });
  let boot = host.syncSetOnline(true);
  for (let i = 0; i < 6 && boot.pendingHttpRequestId !== null; i += 1) {
    const req = boot.effects.find((e) => e.type === "sendHttp");
    if (req?.type !== "sendHttp") break;
    boot = req.url.includes("/auth/ws-ticket")
      ? host.syncDeliverHttpError(req.requestId, "offline-ws")
      : host.syncDeliverHttpResponse(
          req.requestId,
          jsonResponse({ containers: [], nextCursor: null }),
        );
  }
  const signersById = new Map(input.signers.map((s) => [s.userId, s]));

  return {
    close() {
      host.dispose();
      db.close();
    },
    async verifyServedPath({
      allBundles,
      groupHeadsById = new Map(),
      groupHistoricalEnvelopes = new Map(),
      groupPolicyBundles = new Map(),
      levels,
    }) {
      const leaf = levels.at(-1);
      if (!leaf?.head.state.containerKeyEpochId) {
        throw new Error("levels must end at a container with a key epoch id");
      }
      const bundles: Record<string, unknown> = {
        [input.anchor.docManifest.manifestHash]: bundleJson(
          input.anchor.docManifest,
        ),
      };
      for (const entry of allBundles) {
        bundles[entry.manifestHash] = bundleJson(entry);
      }
      for (const level of levels) {
        bundles[level.head.manifestHash] = bundleJson(level.head);
        for (const hist of level.history) {
          bundles[hist.manifestHash] = bundleJson(hist);
        }
      }
      const containerKeks = await Promise.all(
        levels.map((level) =>
          buildContainerKekJson(level, signersById, groupHeadsById),
        ),
      );
      const kekTarget = {
        containerId: leaf.head.state.containerId,
        containerKeyEpoch: leaf.keyEpoch,
        containerKeyEpochId: leaf.head.state.containerKeyEpochId,
        containerManifestHash: leaf.head.manifestHash,
      };
      const documentKeyTargetHash = await computeDocumentContentKeyTargetHash([
        kekTarget,
      ]);
      const batchResponse = {
        bundles,
        omittedBundles: [],
        policyEvidenceByOrganization: {
          [input.anchor.organizationId]: { organizationPayloads: [] },
        },
        results: [
          {
            documentId: input.anchor.documentId,
            projection: {
              authorizingContainerPaths: [
                {
                  containerId: leaf.head.state.containerId,
                  containerKeks,
                  metadataDocumentId: leaf.head.state.metadataDocumentId,
                  organizationId: input.anchor.organizationId,
                  parentContainerId: leaf.head.state.parentContainerId,
                  path: levels.map((level) => level.head.manifestHash),
                },
              ],
              contentKeyBundle: input.anchor.contentKeyBundle,
              documentContainerManifestHistory: allBundles.map(
                (entry) => entry.manifestHash,
              ),
              documentId: input.anchor.documentId,
              documentKekTargets: {
                documentId: input.anchor.documentId,
                documentKeyTargetHash,
                linkSetManifestHash: input.anchor.docManifest.manifestHash,
                linkedContainerKeyEpochIds: [
                  leaf.head.state.containerKeyEpochId,
                ],
                linkedContainerManifestHashes: [leaf.head.manifestHash],
                targets: [kekTarget],
              },
              documentManifest: input.anchor.docManifest.manifestHash,
              documentManifestContainerPaths: [
                input.anchor.docContainerPathHashes,
              ],
              documentManifestHistory: [],
              linkedContainerPublicPaths: [],
              organizationId: input.anchor.organizationId,
            },
          },
        ],
      };

      const incidentCounts = () => {
        const counts = new Map<string, number>();
        for (const row of host.listSecurityIncidents()) {
          counts.set(
            row.code,
            (counts.get(row.code) ?? 0) + row.occurrenceCount,
          );
        }
        return counts;
      };
      const incidentsBefore = incidentCounts();
      const readCheckpoints = () =>
        db
          .query(
            `SELECT object_id, epoch, manifest_hash FROM "access_manifest_checkpoints" WHERE object_kind = 'container' ORDER BY object_id`,
          )
          .all();
      const checkpointsBefore = JSON.stringify(readCheckpoints());
      host.syncRequestDocumentSync(
        NO_BRICK_LOCAL_DOC_ID,
        input.anchor.documentId,
      );
      let status: EngineWasmSyncStatus = host.syncStep();
      let reachedPull = false;
      const maxHttpTurns = 16;
      for (let turn = 0; turn < maxHttpTurns; turn += 1) {
        const httpReq = status.effects.find((e) => e.type === "sendHttp");
        if (httpReq?.type !== "sendHttp") break;
        if (httpReq.url.includes("/documents/writer-projections/query")) {
          status = host.syncDeliverHttpResponse(
            httpReq.requestId,
            jsonResponse(batchResponse),
          );
        } else if (httpReq.url.includes("/policy/member-envelopes")) {
          const parsedUrl = new URL(httpReq.url);
          const stateHash = parsedUrl.searchParams.get("stateHash") ?? "";
          const envResp = groupHistoricalEnvelopes.get(stateHash);
          status = host.syncDeliverHttpResponse(
            httpReq.requestId,
            jsonResponse(
              envResp ?? { error: "not found" },
              envResp ? 200 : 404,
            ),
          );
        } else if (httpReq.url.includes("/principals/group/")) {
          const match = /\/principals\/group\/([^/]+)\/policy/.exec(
            httpReq.url,
          );
          const bundle = groupPolicyBundles.get(match?.[1] ?? "");
          status = host.syncDeliverHttpResponse(
            httpReq.requestId,
            jsonResponse(bundle ?? { error: "not found" }, bundle ? 200 : 404),
          );
        } else if (httpReq.url.includes("/users/me/encryption-keys")) {
          status = host.syncDeliverHttpResponse(
            httpReq.requestId,
            jsonResponse({ keys: [] }),
          );
        } else if (
          httpReq.url.includes(`/documents/${input.anchor.documentId}/sync`)
        ) {
          reachedPull = true;
          status = host.syncDeliverHttpResponse(
            httpReq.requestId,
            jsonResponse({
              acceptedOutgoingUpdateIds: [],
              commitLsn: "0/0",
              commitLsnMode: "untracked",
              contentKeyBundles: [],
              documentId: input.anchor.documentId,
              pullPage: {
                hasMore: false,
                nextCursor: null,
                throughUpdateCount: 0,
                throughUpdateId: null,
              },
              updates: [],
            }),
          );
        } else if (httpReq.url.includes("/auth/ws-ticket")) {
          status = host.syncDeliverHttpError(httpReq.requestId, "offline-ws");
        } else {
          throw new Error(
            `unexpected sync HTTP request: ${httpReq.method} ${httpReq.url}`,
          );
        }
      }
      const leftoverHttp = status.effects.find((e) => e.type === "sendHttp");
      if (leftoverHttp?.type === "sendHttp") {
        throw new Error(
          `noBrickEngineHarness exceeded ${maxHttpTurns} HTTP turns with pending ${leftoverHttp.method} ${leftoverHttp.url}`,
        );
      }
      nowMs += 10;
      const checkpointsAfter = readCheckpoints() as ReadonlyArray<{
        readonly epoch: number;
        readonly manifest_hash: string;
        readonly object_id: string;
      }>;
      if (reachedPull) {
        const byId = new Map(
          checkpointsAfter.map((row) => [row.object_id, row]),
        );
        for (const level of levels) {
          const cp = byId.get(level.head.state.containerId);
          if (
            !cp ||
            cp.epoch !== level.head.state.epoch ||
            cp.manifest_hash !== level.head.manifestHash
          ) {
            throw new Error(
              `accepted projection did not advance checkpoint for ${level.head.state.containerId}`,
            );
          }
        }
      } else if (JSON.stringify(checkpointsAfter) !== checkpointsBefore) {
        throw new Error(
          "refused projection mutated access_manifest_checkpoints",
        );
      }
      let incidentCode: string | null = null;
      for (const [code, count] of incidentCounts()) {
        if (count > (incidentsBefore.get(code) ?? 0)) {
          incidentCode = code;
          break;
        }
      }
      return {
        incidentCode,
        laneError:
          status.lastLaneErrors?.[`doc:${input.anchor.documentId}`] ?? null,
        outcome: reachedPull ? "accepted" : "refused",
      };
    },
  };
}
