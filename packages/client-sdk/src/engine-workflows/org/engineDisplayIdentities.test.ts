import { expect, test } from "bun:test";
import type { EngineClient } from "../../engine";
import {
  formatCompactDisplayId,
  formatShortDisplayId,
  resolveEngineDisplayIdentities,
} from "./engineDisplayIdentities";

test("resolveEngineDisplayIdentities dispatches through EngineClient", async () => {
  const dispatched: unknown[] = [];
  const client = {
    dispatch: async (cmd: unknown) => {
      dispatched.push(cmd);
      return {
        identities: {
          devices: [
            {
              deviceId: "dev-1",
              deviceLabel: "MacBook Pro",
              fallbackLabel: "MacBook Pro",
              isCurrentDevice: true,
            },
          ],
          users: [
            {
              displayName: "Ada Lovelace",
              fallbackLabel: "Ada Lovelace",
              isSelf: false,
              profileDocumentId: "doc-ada",
              rosterStatus: "active",
              userId: "user-ada",
            },
          ],
        },
        kind: "displayIdentities" as const,
      };
    },
  } as unknown as EngineClient;

  const result = await resolveEngineDisplayIdentities(client, {
    deviceIds: ["dev-1"],
    identityTrustDomain: "https://api.example",
    organizationId: "org-1",
    requesterUserId: "user-me",
    userIds: ["user-ada"],
  });

  expect(dispatched).toEqual([
    {
      input: {
        deviceIds: ["dev-1"],
        identityTrustDomain: "https://api.example",
        organizationId: "org-1",
        requesterUserId: "user-me",
        userIds: ["user-ada"],
      },
      method: "resolveDisplayIdentities",
    },
  ]);
  expect(result.users[0]?.displayName).toBe("Ada Lovelace");
  expect(result.devices[0]?.deviceLabel).toBe("MacBook Pro");
});

test("canonical short and compact display ID formatters match Rust short_display_id", () => {
  expect(formatShortDisplayId("  0123456789abcdef  ")).toBe("01234567");
  expect(formatCompactDisplayId("0123456789abcdef")).toBe("01234567…");
  expect(formatCompactDisplayId("short-id")).toBe("short-id");
});
