import { chmodSync, writeFileSync } from "node:fs";
import { db, initializeApiDatabase } from "@tearleads/api-shared/postgres";
import {
  authorUserDeviceState,
  generateUserDeviceKeys,
  type UserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { createIsLiveUserSession } from "../../src/middleware/session";
import { createRealtimeGateway } from "../../src/realtime/realtimeGateway";
import { createWebSocketTicketConsumer } from "../../src/realtime/wsTicket";
import { createRouteApp } from "../../src/routeApp";
import { getDefaultApiServiceRuntime } from "../../src/services/runtime";
import { withActiveTransparencyLogId } from "../../src/workflows/transparency/activeLog";
import { signTransparencyLogFrontier } from "../../src/workflows/transparency/checkpointSigner";
import { drainTransparencyLogForEnvelope } from "../../src/workflows/transparency/proofEnvelope";
import {
  createTestWitnessTarget,
  provisionTestTransparencyLog,
  witnessCurrentFrontierForTest,
} from "../../src/workflows/transparency/sequencerWitness.testFixtures";
import { RFC6962_EMPTY_TREE_HASH } from "../../src/workflows/transparency/tileEngine";
import { fetchUserDeviceChain } from "./api";
import { submitAddOrganizationMember } from "./organizations/organizationGroupPolicyCommit";
import { registerAndAuthenticateWithOrganization } from "./registerUser";

interface WsSocketData {
  readonly sessionId: string;
  readonly userId: string;
}

interface ProvisionedDeviceJson {
  readonly deviceId: string;
  readonly signingPublicKeyB64: string;
  readonly signingSecretKeyB64: string;
  readonly encapsulationPublicKeyB64: string;
  readonly encapsulationSecretKeyB64: string;
}

interface ProvisionedUserJson {
  readonly userId: string;
  readonly organizationId: string;
  readonly rootContainerId: string;
  readonly rootSigningPublicKeyB64: string;
  readonly rootSigningSecretKeyB64: string;
  readonly rootRecoveryPublicKeyB64: string;
  readonly rootRecoverySecretKeyB64: string;
  readonly userEncryptionPublicKeyB64: string;
  readonly userDeviceStateHash: string;
  readonly userKeyEpoch: number;
  readonly devices: readonly ProvisionedDeviceJson[];
}

function serializeDevice(device: UserDeviceKeys): ProvisionedDeviceJson {
  return {
    deviceId: device.deviceId,
    signingPublicKeyB64: bytesToBase64(device.signingKeyPair.signingPublicKey),
    signingSecretKeyB64: bytesToBase64(device.signingKeyPair.signingPrivateKey),
    encapsulationPublicKeyB64: bytesToBase64(
      device.encapsulationKeyPair.publicKey,
    ),
    encapsulationSecretKeyB64: bytesToBase64(
      device.encapsulationKeyPair.secretKey,
    ),
  };
}

function serializeUser(
  user: TestUser,
  organizationId: string,
  devices: readonly UserDeviceKeys[],
): ProvisionedUserJson {
  return {
    userId: user.userId,
    organizationId,
    rootContainerId: user.rootContainerId,
    rootSigningPublicKeyB64: bytesToBase64(user.signing.signingPublicKey),
    rootSigningSecretKeyB64: bytesToBase64(user.signing.signingPrivateKey),
    rootRecoveryPublicKeyB64: bytesToBase64(user.kem.publicKey),
    rootRecoverySecretKeyB64: bytesToBase64(user.kem.secretKey),
    userEncryptionPublicKeyB64: bytesToBase64(user.userEncryptionKem.publicKey),
    userDeviceStateHash: user.userDeviceStateHash,
    userKeyEpoch: user.userKeyEpoch,
    devices: devices.map(serializeDevice),
  };
}

async function enrollSecondaryDevice(
  app: ReturnType<typeof createRouteApp>,
  user: TestUser,
  device2: UserDeviceKeys,
  apiOrigin: string,
): Promise<void> {
  const chainRes = await fetchUserDeviceChain(user.userId, user.token);
  invariant(
    chainRes.status === 200,
    `device chain fetch failed: ${chainRes.status}`,
  );
  const served = (await chainRes.json()) as { links: UserDeviceStateLink[] };
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  invariant(verified.ok, "expected valid genesis device chain");
  const authored = await authorUserDeviceState({
    identity,
    progress: verified.value,
    addDevices: [
      {
        deviceId: device2.deviceId,
        signingPublicKey: device2.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: device2.encapsulationKeyPair.publicKey,
        label: "Rust Device 2",
        descriptor: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [user.userKeyEpochSecret],
    signer: { kind: "root", signingPrivateKey: user.signing.signingPrivateKey },
    signedAt: new Date("2026-04-08T12:00:00.000Z").toISOString(),
  });
  const res = await app.fetch(
    new Request(`${apiOrigin}/auth/device-state`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${user.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(authored.bundle),
    }),
  );
  invariant(
    res.status === 200,
    `PUT /auth/device-state failed (${res.status}): ${await res.text()}`,
  );
  const nextStateHash = authored.progress.stateHashes.at(-1);
  invariant(nextStateHash, "expected updated device stateHash");
  user.userDeviceStateHash = nextStateHash;
}

async function admitMemberToOrg(
  actor: TestUser,
  member: TestUser,
  organizationId: string,
  identityTrustDomain: string,
): Promise<string> {
  const { memberGroupId, response } = await submitAddOrganizationMember({
    actor,
    identityTrustDomain,
    member,
    organizationId,
  });
  if (response) {
    invariant(
      response.status === 200,
      `admit member failed (${response.status}): ${await response.text()}`,
    );
  }
  return memberGroupId;
}

function parseProvisionFileArg(argv: readonly string[]): string {
  const idx = argv.indexOf("--provision-file");
  const path = idx >= 0 ? argv[idx + 1] : undefined;
  invariant(
    path && path.length > 0,
    "usage: rustLiveApiParityServer.ts --provision-file <path>",
  );
  return path;
}

async function main(): Promise<void> {
  const provisionFile = parseProvisionFileArg(process.argv.slice(2));
  await initializeApiDatabase();

  const localLogId = "transparency.tearleads.com/v1/local";
  const provisionedLog = await provisionTestTransparencyLog({
    c2spFillByte: 0x42,
    logId: localLogId,
    mlDsaFillByte: 0x41,
  });
  invariant(
    provisionedLog.c2spKeyPair !== null,
    "expected C2SP Ed25519 key pair for local transparency log",
  );
  const localWitness = createTestWitnessTarget(
    "witness.local.tearleads/v1",
    0x43,
  );
  const t0 = new Date();
  await signTransparencyLogFrontier(db, {
    logId: provisionedLog.logId,
    now: t0,
    signingKey: provisionedLog.signingKey,
  });
  await witnessCurrentFrontierForTest(provisionedLog, localWitness, t0);

  Object.assign(process.env, {
    TRANSPARENCY_ACTIVE_LOG_ID: provisionedLog.logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([
      {
        c2spEd25519SeedBase64: bytesToBase64(provisionedLog.c2spKeyPair.seed),
        logId: provisionedLog.logId,
        mlDsa87SeedBase64: bytesToBase64(provisionedLog.mlDsa87Seed),
      },
    ]),
  });

  const defaultRuntime = getDefaultApiServiceRuntime();
  const app = createRouteApp({
    runtime: {
      ...defaultRuntime,
      transparencyLogId: provisionedLog.logId,
      transparencySigningKeys: new Map([
        [provisionedLog.logId, provisionedLog.signingKey],
      ]),
    },
  });
  const isLiveSession = createIsLiveUserSession(
    defaultRuntime.keyValueStore.get,
  );
  const consumeTicket = createWebSocketTicketConsumer(isLiveSession);
  const openSockets = new Set<Bun.ServerWebSocket<WsSocketData>>();
  const realtimeGateway = createRealtimeGateway({
    validateSession: isLiveSession,
  });
  realtimeGateway.start();

  const server = Bun.serve<WsSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    fetch: async (request, bunServer) => {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const url = new URL(request.url);
        if (url.pathname !== "/events") {
          return new Response("WebSocket endpoint not found", { status: 404 });
        }
        const identity = await consumeTicket(
          url.searchParams.get("ticket") ?? "",
        );
        if (!identity) {
          return new Response("WebSocket ticket required", { status: 401 });
        }
        if (bunServer.upgrade(request, { data: identity })) {
          return undefined;
        }
        return new Response("WebSocket upgrade failed", { status: 400 });
      }
      if (
        request.method === "GET" &&
        new URL(request.url).pathname.endsWith("/checkpoint")
      ) {
        await drainTransparencyLogForEnvelope(
          { db, signingKey: provisionedLog.signingKey },
          provisionedLog.logId,
        );
        await witnessCurrentFrontierForTest(
          provisionedLog,
          localWitness,
          new Date(),
        );
      }
      return app.fetch(request);
    },
    websocket: {
      get maxPayloadLength() {
        return realtimeGateway.websocket.maxPayloadLength;
      },
      open(ws) {
        openSockets.add(ws);
        realtimeGateway.websocket.open(ws);
      },
      message(ws, message) {
        return realtimeGateway.websocket.message(ws, message);
      },
      close(ws) {
        openSockets.delete(ws);
        realtimeGateway.websocket.close(ws);
      },
    },
  });

  const apiOrigin = server.url.origin;
  const alice = createTestUser();
  const aliceDevice2 = generateUserDeviceKeys();
  const bob = createTestUser();
  const { aliceMemberGroupId, aliceOrgId, bobOrgId } =
    await withActiveTransparencyLogId(provisionedLog.logId, async () => {
      const aOrgId = await registerAndAuthenticateWithOrganization(alice, {
        identityTrustDomain: apiOrigin,
      });
      await enrollSecondaryDevice(app, alice, aliceDevice2, apiOrigin);
      const bOrgId = await registerAndAuthenticateWithOrganization(bob, {
        identityTrustDomain: apiOrigin,
      });
      const memberGroupId = await admitMemberToOrg(
        alice,
        bob,
        aOrgId,
        apiOrigin,
      );
      return {
        aliceMemberGroupId: memberGroupId,
        aliceOrgId: aOrgId,
        bobOrgId: bOrgId,
      };
    });

  await drainTransparencyLogForEnvelope(
    { db, signingKey: provisionedLog.signingKey },
    provisionedLog.logId,
  );
  await witnessCurrentFrontierForTest(provisionedLog, localWitness, new Date());

  const transparencyTrustManifestJson = JSON.stringify({
    globalLog: {
      c2spEd25519PublicKey: bytesToBase64(provisionedLog.c2spKeyPair.publicKey),
      genesisAnchor: {
        logRoot: RFC6962_EMPTY_TREE_HASH,
        sourceCheckpoint: null,
        treeSize: 0,
      },
      logId: provisionedLog.logId,
      logMlDsa87PublicKey: bytesToBase64(
        provisionedLog.signingKey.mlDsa87PublicKey,
      ),
      maxColludingFaults: 0,
      requiredWitnesses: 1,
      witnesses: [
        {
          algorithm: "ed25519-cosignature-v1",
          publicKey: bytesToBase64(localWitness.keyPair.publicKey),
          witnessId: localWitness.target.witnessId,
        },
      ],
    },
    orgShards: {},
    tier: "local",
    version: 1,
  });

  const payload = {
    alice: serializeUser(alice, aliceOrgId, [alice.device, aliceDevice2]),
    aliceMemberGroupId,
    apiOrigin,
    bob: serializeUser(bob, bobOrgId, [bob.device]),
    transparencyLogId: provisionedLog.logId,
    transparencyTestLogSigningKeyB64: bytesToBase64(
      provisionedLog.signingKey.mlDsa87SecretKey,
    ),
    transparencyTestWitnessId: localWitness.target.witnessId,
    transparencyTestWitnessSeedB64: bytesToBase64(localWitness.keyPair.seed),
    transparencyTrustManifestJson,
  };
  writeFileSync(provisionFile, JSON.stringify(payload), { mode: 0o600 });
  chmodSync(provisionFile, 0o600);

  const shutdown = () => {
    realtimeGateway.stop();
    for (const socket of openSockets) {
      try {
        socket.close(1001, "Parity server shutting down");
      } catch {
        // Socket may already be closing.
      }
    }
    openSockets.clear();
    void server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Non-secret readiness handshake read by scripts/testing/runRustLiveApiParity.ts.
  process.stdout.write(`READY ${server.url.origin}\n`);
}

await main();
