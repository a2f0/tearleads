import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import {
  createEngineWasmHost,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { signRootIdentityPop } from "@tearleads/crypto/transparency";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createBunSqliteAdapter,
  type MemberIdentityChainUser,
  type MemberIdentityOutcome,
  readEngineWasm,
} from "@tearleads/test-utils";
import {
  buildChainScenarioArtifacts,
  CHAIN_ADMIN_GROUP_ID,
  CHAIN_API_ORIGIN,
  CHAIN_CONTAINER_ID,
  CHAIN_MEMBER_GROUP_ID,
  CHAIN_NOW_ISO,
  CHAIN_ORG_ID,
  type ChainPeopleSet,
  type ChainPerson,
  type ChainScenarioSpec,
  servedPolicyJson,
} from "./memberIdentityChainFixtures";
import { jsonResponse } from "./noBrickEngineHarness";
import { bundleJson } from "./noBrickManifestFixtures";

export {
  type ChainEventSpec,
  type ChainPeopleSet,
  type ChainScenarioSpec,
  createChainPeopleSet,
} from "./memberIdentityChainFixtures";

/**
 * Real Rust `tearleads-engine-wasm` harness driving
 * `remoteContainerMutation` (`share`) -> `refuse_unknown_person` ->
 * `verify_roster_vouched_recipient` for `MemberIdentityChain.tla` scenarios.
 */

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

export interface ChainRunResult {
  readonly outcome: MemberIdentityOutcome;
  readonly vouchedUsers: readonly MemberIdentityChainUser[];
  readonly status: string | null;
  readonly incidentCode: string | null;
  readonly error: string | null;
}

function insertPin(
  db: Database,
  person: ChainPerson,
  table: "trusted" | "observed",
): void {
  const sigB64 = bytesToBase64(person.signing.publicKey);
  const recB64 = bytesToBase64(person.recovery.publicKey);
  if (table === "trusted") {
    db.query(
      `INSERT INTO "trusted_user_identity_pins" (
        identity_trust_domain, user_id, format_version,
        signing_suite, signing_public_key, signing_key_fingerprint,
        encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint,
        first_seen_at, provenance
      ) VALUES (?1, ?2, 1, 'ML-DSA-87', ?3, ?4, 'ML-KEM-1024', ?5, ?6, ?7, 'link')`,
    ).run(
      CHAIN_API_ORIGIN,
      person.userId,
      sigB64,
      person.signing.fingerprint,
      recB64,
      person.recovery.fingerprint,
      CHAIN_NOW_ISO,
    );
    return;
  }
  db.query(
    `INSERT INTO "organization_observed_identity_pins" (
      identity_trust_domain, organization_id, user_id, format_version,
      signing_suite, signing_public_key, signing_key_fingerprint,
      encapsulation_suite, encapsulation_public_key, encapsulation_key_fingerprint,
      first_seen_at
    ) VALUES (?1, ?2, ?3, 1, 'ML-DSA-87', ?4, ?5, 'ML-KEM-1024', ?6, ?7, ?8)`,
  ).run(
    CHAIN_API_ORIGIN,
    CHAIN_ORG_ID,
    person.userId,
    sigB64,
    person.signing.fingerprint,
    recB64,
    person.recovery.fingerprint,
    CHAIN_NOW_ISO,
  );
}

export async function runChainScenario(
  peopleSet: ChainPeopleSet,
  spec: ChainScenarioSpec,
): Promise<ChainRunResult> {
  const { people, impostors } = peopleSet;
  const targetUserId = people[spec.target].userId;
  const {
    caller,
    adminsEntry,
    membersEntries,
    orgEntry,
    folderCreate,
    folderManifest,
    folderKek,
  } = await buildChainScenarioArtifacts(peopleSet, spec);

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
    wasmModule: readEngineWasm(ENGINE_WASM_PATH),
  });
  try {
    host.migrateSchema();
    host.syncInit({
      apiOrigin: CHAIN_API_ORIGIN,
      deviceId: "device-1",
      userId: caller.userId,
    });
    host.syncSetOnline(false);
    host.syncSetSession({
      issuedAtMs: nowMs,
      token: "tok-chain",
      userId: caller.userId,
    });
    const callerPubB64 = bytesToBase64(caller.keyPair.signingPublicKey);
    host.syncInstallCredentials({
      author: {
        organizationId: CHAIN_ORG_ID,
        signerDeviceId: "device-1",
        signerPublicKeyBase64: callerPubB64,
        signerSecretKeyBase64: bytesToBase64(caller.keyPair.signingPrivateKey),
        signerUserId: caller.userId,
      },
      signerPublicKeys: [
        {
          deviceId: "device-1",
          keyFingerprint: caller.signingFingerprint,
          publicKeyBase64: callerPubB64,
          userId: caller.userId,
        },
        {
          deviceId: "root",
          keyFingerprint: caller.signingFingerprint,
          publicKeyBase64: callerPubB64,
          userId: caller.userId,
        },
      ],
    });

    for (const rootUser of spec.linkRoots) {
      const basePerson = people[rootUser];
      const pinPerson =
        spec.corruptedRecoveryFor === rootUser
          ? { ...basePerson, recovery: impostors[rootUser].recovery }
          : spec.corruptedIdentityFor === rootUser
            ? impostors[rootUser]
            : basePerson;
      insertPin(db, pinPerson, "trusted");
    }
    const initialObservedIds = new Set<string>();
    for (const obsUser of spec.observedRoots ?? []) {
      insertPin(db, people[obsUser], "observed");
      initialObservedIds.add(people[obsUser].userId);
    }

    const byUserId = new Map<string, ChainPerson>();
    const modelIdByUserId = new Map<string, MemberIdentityChainUser>();
    for (const modelId of ["a", "b", "c", "d"] as const) {
      const person = people[modelId];
      byUserId.set(
        person.userId,
        spec.corruptedIdentityFor === modelId ? impostors[modelId] : person,
      );
      modelIdByUserId.set(person.userId, modelId);
    }
    const envelopesByHash = new Map(
      membersEntries.map((entry) => [
        entry.state.stateHash,
        {
          principalType: "group",
          principalId: CHAIN_MEMBER_GROUP_ID,
          stateHash: entry.state.stateHash,
          epoch: entry.state.keyEpoch,
          envelopes: entry.memberEnvelopes,
        },
      ]),
    );

    let status: EngineWasmSyncStatus = host.remoteContainerMutation({
      operation: "share",
      containerId: CHAIN_CONTAINER_ID,
      subjectId: targetUserId,
      accessLevel: "read",
      nowIso: CHAIN_NOW_ISO,
      author: {
        organizationId: CHAIN_ORG_ID,
        signerUserId: caller.userId,
        signerDeviceId: "root",
        signerPublicKeyBase64: callerPubB64,
        signerSecretKeyBase64: bytesToBase64(caller.keyPair.signingPrivateKey),
      },
    });

    for (let turn = 0; turn < 48; turn += 1) {
      const req = status.effects.find((effect) => effect.type === "sendHttp");
      if (req?.type !== "sendHttp") {
        break;
      }
      const parsed = new URL(req.url);
      const path = parsed.pathname;
      const afterVersion = Number(parsed.searchParams.get("afterVersion") ?? 0);

      if (path.startsWith("/auth/user-identity/")) {
        const uid = path.slice("/auth/user-identity/".length);
        const modelId = modelIdByUserId.get(uid);
        if (modelId && spec.missingIdentityFor === modelId) {
          status = host.syncDeliverHttpResponse(
            req.requestId,
            jsonResponse({ error: "not found" }, 404),
          );
          continue;
        }
        const person = byUserId.get(uid);
        let identityBody: Record<string, unknown> | null = null;
        if (person) {
          const signedPop = await signRootIdentityPop({
            deterministic: true,
            identityTrustDomain: CHAIN_API_ORIGIN,
            rootRecoveryPublicKey: person.recovery.publicKey,
            rootSigningPublicKey: person.signing.publicKey,
            rootSigningSecretKey: person.signing.privateKey,
            signedAt: CHAIN_NOW_ISO,
            userId: person.userId,
          });
          identityBody = {
            userId: person.userId,
            signingPublicKey: bytesToBase64(person.signing.publicKey),
            signingKeyFingerprint: person.signing.fingerprint,
            encapsulationPublicKey: bytesToBase64(person.recovery.publicKey),
            encapsulationKeyFingerprint: person.recovery.fingerprint,
            rootIdentityPop: JSON.parse(signedPop.signedJson),
          };
        }
        status = host.syncDeliverHttpResponse(
          req.requestId,
          identityBody
            ? jsonResponse(identityBody)
            : jsonResponse({ error: "not found" }, 404),
        );
      } else if (path.startsWith("/auth/device-states/")) {
        const uid = path.slice("/auth/device-states/".length);
        const person = byUserId.get(uid);
        status = host.syncDeliverHttpResponse(
          req.requestId,
          person
            ? jsonResponse({
                userId: person.userId,
                head: { version: 1, stateHash: person.device.stateHash },
                links: afterVersion >= 1 ? [] : [person.device.bundle.link],
                nextAfterVersion: null,
              })
            : jsonResponse({ error: "not found" }, 404),
        );
      } else if (path === `/principals/organization/${CHAIN_ORG_ID}/policy`) {
        const res = servedPolicyJson([orgEntry], afterVersion);
        status = host.syncDeliverHttpResponse(
          req.requestId,
          jsonResponse(res.payload, res.status),
        );
      } else if (path === `/principals/group/${CHAIN_ADMIN_GROUP_ID}/policy`) {
        const res = servedPolicyJson([adminsEntry], afterVersion);
        status = host.syncDeliverHttpResponse(
          req.requestId,
          jsonResponse(res.payload, res.status),
        );
      } else if (path === `/principals/group/${CHAIN_MEMBER_GROUP_ID}/policy`) {
        const res = servedPolicyJson(
          membersEntries,
          afterVersion,
          spec.omitHistoryVersion,
        );
        status = host.syncDeliverHttpResponse(
          req.requestId,
          jsonResponse(res.payload, res.status),
        );
      } else if (
        path ===
        `/principals/group/${CHAIN_MEMBER_GROUP_ID}/policy/member-envelopes`
      ) {
        const stateHash = parsed.searchParams.get("stateHash") ?? "";
        const env = envelopesByHash.get(stateHash);
        status = host.syncDeliverHttpResponse(
          req.requestId,
          jsonResponse(env ?? { error: "not found" }, env ? 200 : 404),
        );
      } else if (path.endsWith("/writer-projections/query")) {
        status = host.syncDeliverHttpResponse(
          req.requestId,
          jsonResponse({
            bundles: {
              [folderCreate.manifestHash]: bundleJson(folderCreate),
              [folderManifest.manifestHash]: bundleJson(folderManifest),
            },
            omittedBundles: [],
            policyEvidenceByOrganization: {
              [CHAIN_ORG_ID]: { organizationPayloads: [] },
            },
            results: [
              {
                containerId: CHAIN_CONTAINER_ID,
                projection: {
                  containerId: CHAIN_CONTAINER_ID,
                  containerKeks: [folderKek],
                  metadataDocumentId: folderManifest.state.metadataDocumentId,
                  organizationId: CHAIN_ORG_ID,
                  parentContainerId: null,
                  path: [folderManifest.manifestHash],
                },
              },
            ],
          }),
        );
      } else if (path.includes("/auth/ws-ticket")) {
        status = host.syncDeliverHttpError(req.requestId, "offline-ws");
      } else {
        throw new Error(`unexpected HTTP request: ${req.method} ${req.url}`);
      }
      nowMs += 10;
    }

    const result = status.lastWorkflowResult;
    if (!result) {
      throw new Error("remoteContainerMutation did not settle within 48 turns");
    }
    const data: {
      readonly status?: unknown;
      readonly outcome?: unknown;
    } | null =
      result.ok &&
      typeof result.data === "object" &&
      result.data !== null &&
      !Array.isArray(result.data)
        ? result.data
        : null;
    const resultStatus =
      typeof data?.status === "string"
        ? data.status
        : typeof data?.outcome === "string"
          ? data.outcome
          : null;

    const observedRows = db
      .query(
        `SELECT user_id FROM "organization_observed_identity_pins" WHERE organization_id = ?1 ORDER BY user_id`,
      )
      .all(CHAIN_ORG_ID) as ReadonlyArray<{ readonly user_id: string }>;
    const newlyVouched: MemberIdentityChainUser[] = [];
    for (const row of observedRows) {
      if (initialObservedIds.has(row.user_id)) {
        continue;
      }
      const modelId = modelIdByUserId.get(row.user_id);
      if (!modelId) {
        throw new Error(`unexpected observed pin user_id: ${row.user_id}`);
      }
      newlyVouched.push(modelId);
    }
    newlyVouched.sort();

    // Durable Link roots must remain untouched (no upgrade/downgrade).
    const trustedRows = db
      .query(
        `SELECT user_id, provenance FROM "trusted_user_identity_pins" ORDER BY user_id`,
      )
      .all() as ReadonlyArray<{
      readonly user_id: string;
      readonly provenance: string;
    }>;
    const expectedTrusted = [...spec.linkRoots]
      .map((u) => people[u].userId)
      .sort();
    if (
      JSON.stringify(trustedRows.map((r) => r.user_id)) !==
        JSON.stringify(expectedTrusted) ||
      trustedRows.some((r) => r.provenance !== "link")
    ) {
      throw new Error(
        `trusted_user_identity_pins drifted: ${JSON.stringify(trustedRows)}`,
      );
    }

    const incidents = host.listSecurityIncidents();
    const admitted =
      result.ok && resultStatus !== "unvouched" && resultStatus !== "refused";
    return {
      outcome: admitted ? "accepted" : "refused",
      vouchedUsers: newlyVouched,
      status: resultStatus,
      incidentCode: incidents[0]?.code ?? null,
      error: result.ok ? null : (result.error ?? null),
    };
  } finally {
    host.dispose();
    db.close();
  }
}
