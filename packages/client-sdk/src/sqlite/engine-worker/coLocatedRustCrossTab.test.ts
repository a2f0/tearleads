import { expect, test } from "bun:test";
import {
  CoLocatedRustCrossTabChannel,
  type CoLocatedRustCrossTabHandlers,
} from "./coLocatedRustCrossTab";

const ignore = () => undefined;
const HANDLERS: CoLocatedRustCrossTabHandlers = {
  onDatabaseDeleted: ignore,
  onDeleteDatabaseRequest: ignore,
  onForwardedCommand: ignore,
  onInvalidateSlices: ignore,
  onLeaderClosing: ignore,
  onLeaderPing: ignore,
  onLeaderReady: ignore,
  onOtherEngineLeader: ignore,
  onPaymentRequired: ignore,
  onSyncStatus: ignore,
};

test("a leader that never answers gets longer for a seed than for a read", async () => {
  const channel = new CoLocatedRustCrossTabChannel(
    "tab-1",
    "cross-tab-timeout-test",
    undefined,
    10,
    () => ({
      addEventListener: ignore,
      close: ignore,
      postMessage: ignore,
      removeEventListener: ignore,
    }),
    HANDLERS,
  );
  try {
    await expect(
      channel.forward({ containerId: "ctr-1", method: "listDocuments" }),
    ).rejects.toThrow(
      'Forwarded Rust engine command "listDocuments" timed out after 10ms.',
    );
    await expect(
      channel.forward({
        method: "seedVerifyLocal",
        params: {
          assets: {},
          rootId: "root-1",
          signingPrivateKeyBase64: "",
          writerUserId: "user-1",
        },
      }),
    ).rejects.toThrow(
      'Forwarded Rust engine command "seedVerifyLocal" timed out after 40ms.',
    );
  } finally {
    channel.close();
  }
});
