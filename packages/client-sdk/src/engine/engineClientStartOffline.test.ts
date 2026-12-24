import { expect, test } from "bun:test";
import { openNativeMemoryEngine } from "@tearleads/core/native";
import type { CoLocatedSyncNetworkOptions } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
} from "./index";

const USER_ID = "user-start-offline";

/** Sync with a session, which has a lot to ask as soon as it may. */
function start(online: boolean | undefined, token = "token") {
  return {
    config: {
      apiOrigin: "https://api.example.test",
      deviceId: "device-start-offline",
      userId: USER_ID,
    },
    initialCrawl: true,
    method: "syncStart",
    ...(online === undefined ? {} : { online }),
    session: { issuedAtMs: Date.now(), token, userId: USER_ID },
  } as const;
}

const TRANSPORTS = {
  "in this process": (syncNetwork: CoLocatedSyncNetworkOptions) =>
    createDirectEngineTransport(openNativeMemoryEngine(), {
      closeHostOnClose: true,
      syncNetwork,
    }),
  "behind a channel": (syncNetwork: CoLocatedSyncNetworkOptions) => {
    const engine = openNativeMemoryEngine();
    return createRemoteEngineTransport(
      {
        callRawProto: async (bytes) => engine.callRawProto(bytes),
        close: () => engine.close(),
      },
      { closeChannelOnClose: true, syncNetwork },
    );
  },
};

for (const [place, open] of Object.entries(TRANSPORTS)) {
  test(`sync that starts offline, ${place}, asks for nothing until it is online`, async () => {
    const asked: string[] = [];
    const client = createEngineClient(
      open({
        createWebSocket: (url) => {
          asked.push(url);
          throw new Error("no socket in this test");
        },
        // Nobody answers, so each start asks its own first questions.
        fetchImpl: (url) => {
          asked.push(url);
          return new Promise<Response>(() => undefined);
        },
      }),
    );
    try {
      await client.dispatch({ method: "migrateSchema" });
      const offline = await client.dispatch(start(false));
      expect(offline).toMatchObject({ status: { authenticated: true } });
      await client.dispatch({ method: "syncNow" });
      expect(asked).toEqual([]);

      // The same sync goes on, and a start that says nothing leaves it as it is.
      await client.dispatch(start(undefined));
      expect(asked).toEqual([]);
      await client.dispatch(start(true));
      expect(asked).not.toEqual([]);

      const before = asked.length;
      await client.dispatch(start(false));
      await client.dispatch({ method: "syncNow" });
      expect(asked).toHaveLength(before);
    } finally {
      await client.close();
    }
  });
  test(`sync that goes online with a new session, ${place}, asks with that one`, async () => {
    const tokens: Array<string | null> = [];
    const client = createEngineClient(
      open({
        createWebSocket: () => {
          throw new Error("no socket in this test");
        },
        fetchImpl: (_url, init) => {
          tokens.push(new Headers(init?.headers).get("authorization"));
          return new Promise<Response>(() => undefined);
        },
      }),
    );
    try {
      await client.dispatch({ method: "migrateSchema" });
      await client.dispatch(start(false, "old"));
      await client.dispatch(start(true, "new"));
      expect(tokens).not.toEqual([]);
      expect(new Set(tokens)).toEqual(new Set(["Bearer new"]));
    } finally {
      await client.close();
    }
  });
}
