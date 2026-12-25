import { chmodSync, writeFileSync } from "node:fs";
import { db, initializeApiDatabase } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import {
  authorUserDeviceState,
  generateKemSeedAndKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
  type UserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { getPrincipalStatePayloadForState } from "../../src/access/read/principalStateStore";
import { createIsLiveUserSession } from "../../src/middleware/session";
import { createRealtimeGateway } from "../../src/realtime/realtimeGateway";
import { createWebSocketTicketConsumer } from "../../src/realtime/wsTicket";
import { routeApp } from "../../src/routeApp";
import { getDefaultApiServiceRuntime } from "../../src/services/runtime";
import { fetchUserDeviceChain } from "./api";
import { withGroupMembershipContainerMutations } from "./organizationMembershipGrants";
import { createPrincipalMemberEnvelopes } from "./principalMemberEnvelopes";
import {
  loadVerifiedPrincipalPolicy,
  submitOrganizationGroupPolicyCommit,
} from "./principalPolicy";
import { signPrincipalStateBundle } from "./principalState";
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

interface ProvisionOutputJson {
  readonly apiOrigin: string;
  readonly alice: ProvisionedUserJson;
  readonly bob: ProvisionedUserJson;
  readonly aliceMemberGroupId: string;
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
  user: TestUser,
  device2: UserDeviceKeys,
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
  const res = await routeApp.fetch(
    new Request("http://localhost/auth/device-state", {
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
): Promise<string> {
  const [organization] = await db
    .select({ memberGroupId: organizations.memberGroupId })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  invariant(organization, "expected organization row");
  const currentPolicy = await loadVerifiedPrincipalPolicy(
    db,
    "group",
    organization.memberGroupId,
  );
  const currentState = currentPolicy.state;
  const currentPayload = await getPrincipalStatePayloadForState(
    "group",
    organization.memberGroupId,
    currentState.stateHash,
    db,
  );
  invariant(currentPayload, "expected current Members payload");
  const projection = [
    ...currentPolicy.projection.map((entry) => ({
      userId: entry.userId,
      role: entry.role,
      identityBundleFingerprint: entry.identityBundleFingerprint,
    })),
    { userId: member.userId, role: "member" as const },
  ];
  const principalKem = generateKemSeedAndKeyPair();
  const { memberEnvelopes, stateMembers } =
    await createPrincipalMemberEnvelopes({
      principalSecretKey: principalKem.secretKey,
      projection,
    });
  const signedState = await signPrincipalStateBundle({
    principalType: "group",
    principalId: organization.memberGroupId,
    version: currentState.version + 1,
    prevStateHash: currentState.stateHash,
    keyEpoch: currentState.keyEpoch + 1,
    encapsulationPublicKey: bytesToBase64(principalKem.publicKey),
    keyFingerprint: await toFingerprint(principalKem.publicKey),
    members: stateMembers,
    projection,
    grants: currentPolicy.grants,
    externalAuthority: null,
    payloadCiphertext: currentPayload.ciphertext,
    signedAt: new Date("2026-04-08T16:00:00.000Z").toISOString(),
    signerUserId: actor.userId,
    signerUserKeyFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
    memberEnvelopes,
  });
  const response = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: organization.memberGroupId,
    groupPolicy: await withGroupMembershipContainerMutations({
      actor,
      currentPolicy,
      signedState,
    }),
    organizationId,
  });
  invariant(
    response.status === 200,
    `admit member failed (${response.status}): ${await response.text()}`,
  );
  return organization.memberGroupId;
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
  const defaultRuntime = getDefaultApiServiceRuntime();
  const isLiveSession = createIsLiveUserSession(
    defaultRuntime.keyValueStore.get,
  );
  const consumeTicket = createWebSocketTicketConsumer(isLiveSession);
  const openSockets = new Set<Bun.ServerWebSocket<WsSocketData>>();
  const realtimeGateway = createRealtimeGateway({
    validateSession: isLiveSession,
  });
  realtimeGateway.start();

  const alice = createTestUser();
  const aliceOrgId = await registerAndAuthenticateWithOrganization(alice);
  const aliceDevice2 = generateUserDeviceKeys();
  await enrollSecondaryDevice(alice, aliceDevice2);

  const bob = createTestUser();
  const bobOrgId = await registerAndAuthenticateWithOrganization(bob);
  const aliceMemberGroupId = await admitMemberToOrg(alice, bob, aliceOrgId);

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
      return routeApp.fetch(request);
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

  const payload: ProvisionOutputJson = {
    apiOrigin: server.url.origin,
    alice: serializeUser(alice, aliceOrgId, [alice.device, aliceDevice2]),
    bob: serializeUser(bob, bobOrgId, [bob.device]),
    aliceMemberGroupId,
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
