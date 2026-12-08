import { expect, spyOn, test } from "bun:test";
import { provisioningSpec } from "./provisioningSpec";
import { createSdkHost } from "./sdkHost";

function requiredMatch(source: string, pattern: RegExp): string {
  const match = source.match(pattern)?.[1];
  if (match === undefined)
    throw new Error("App Trash definition moved; recheck the scenario.");
  return match;
}

test("the scenario's Trash specification matches the app's public host input", async () => {
  const source = await Bun.file(
    new URL("../../app-domain/src/stores/systemContainers.ts", import.meta.url),
  ).text();
  expect(source).toContain("slotNamespace: ORGANIZATION_TRASH_SLOT_NAMESPACE");
  expect(provisioningSpec).toEqual([
    {
      name: requiredMatch(
        source,
        /EXPLORER_TRASH_CONTAINER_NAME\s*=\s*"([^"]+)"/,
      ),
      icon: requiredMatch(
        source,
        /EXPLORER_TRASH_CONTAINER_ICON\s*=\s*"([^"]+)"/,
      ),
      slotNamespace: "tearleads.organization-trash",
    },
  ]);
});

const idleClient = { exec: async () => ({ rows: [] }) };

test("a host is silent unless the probe listens for what the SDK logs", () => {
  const consoleError = spyOn(console, "error").mockImplementation(
    () => undefined,
  );
  const silent = createSdkHost("http://127.0.0.1:1", "silent", idleClient);
  try {
    silent.logError("unheard");
    expect(consoleError).not.toHaveBeenCalled();
  } finally {
    silent.dispose();
    consoleError.mockRestore();
  }

  // The cold pull refuses a pull over an error the SDK logged, so a logger a
  // probe passes must win over the silent default.
  const heard: unknown[] = [];
  const listening = createSdkHost(
    "http://127.0.0.1:1",
    "listening",
    idleClient,
    {
      logger: {
        log: () => undefined,
        logError: (message) => heard.push(message),
      },
    },
  );
  try {
    listening.logError("sync refused");
    expect(heard).toContain("sync refused");
  } finally {
    listening.dispose();
  }
});
