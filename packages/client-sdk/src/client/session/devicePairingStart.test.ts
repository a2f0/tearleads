import { describe, expect, test } from "bun:test";
import {
  openDevicePairingDescriptor,
  parseDevicePairingToken,
} from "@tearleads/crypto";
import type { InternalPairingSession } from "./devicePairingInitiatorState";
import { startPairingSession } from "./devicePairingStart";

interface CreateBody {
  readonly deviceId: string;
  readonly sealedDescriptor: string | null;
}

function fakeApi() {
  const bodies: CreateBody[] = [];
  const api = {
    createDevicePairingResult: async (body: CreateBody) => {
      bodies.push(body);
      return {
        data: {
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          pairingId: "a".repeat(32),
          statusToken: "b".repeat(64),
        },
        ok: true as const,
        status: 200,
      };
    },
  } as unknown as Parameters<typeof startPairingSession>[0];
  return { api, bodies };
}

describe("startPairingSession", () => {
  test("seals the descriptor under the token's nonce, which the server never sees", async () => {
    const { api, bodies } = fakeApi();
    const sessions = new Map<string, InternalPairingSession>();
    const started = await startPairingSession(api, sessions, {
      descriptor: { os: " Android 16 ", platform: "android" },
    });
    if (started.status !== "started") throw new Error("expected a start");
    const token = parseDevicePairingToken(started.pairing.token);
    const [body] = bodies;
    if (!token || !body?.sealedDescriptor) {
      throw new Error("expected a token and a sealed descriptor");
    }
    expect(JSON.stringify(body)).not.toContain(token.pairingNonceHex);
    expect(
      await openDevicePairingDescriptor({
        deviceId: body.deviceId,
        pairingNonceHex: token.pairingNonceHex,
        sealedDescriptor: body.sealedDescriptor,
      }),
    ).toEqual({ os: "Android 16", platform: "android" });
    expect(sessions.get(token.pairingId)?.pairingNonceHex).toBe(
      token.pairingNonceHex,
    );
  });

  test("reports nothing without a descriptor", async () => {
    const { api, bodies } = fakeApi();
    const started = await startPairingSession(api, new Map());
    expect(started.status).toBe("started");
    expect(bodies[0]?.sealedDescriptor).toBeNull();
  });

  test("refuses a descriptor it cannot seal before opening a rendezvous", async () => {
    const { api, bodies } = fakeApi();
    expect(
      await startPairingSession(api, new Map(), {
        descriptor: { os: "x".repeat(65), platform: "web" },
      }),
    ).toMatchObject({ status: "unavailable" });
    expect(bodies).toHaveLength(0);
  });
});
