import { expect, test } from "bun:test";
import { createMockEngineClient } from "../../../test/helpers/mockEngineClient";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import type { EngineHostSnapshot } from "./EngineProvider";
import { isEngineOpeningForIdentity } from "./resolveReadyEngineClientForIdentity";

const FINGERPRINT = "a".repeat(64);
const DB_NAME = sqliteDbNameForSigningFingerprint(FINGERPRINT);
const TARGET = {
  dbName: DB_NAME,
  persistence: "memory",
  scopeKey: "scope",
} as const;

type Engine = EngineHostSnapshot["engineState"];
type Runtime = NonNullable<EngineHostSnapshot["lifecycle"]["runtimeState"]>;

const READY: Engine = {
  client: createMockEngineClient().client,
  requestId: 1,
  status: "ready",
  target: TARGET,
};
const OPENING: Engine = { requestId: 1, status: "opening", target: TARGET };
const FAILED: Engine = {
  error: "no key",
  requestId: 1,
  status: "error",
  target: TARGET,
};

function isOpening(engineState: Engine, runtimeState: Runtime | null) {
  return isEngineOpeningForIdentity(
    {
      engineState,
      lifecycle: {
        activeDbName: DB_NAME,
        activeSigningFingerprint: FINGERPRINT,
        hasLifecycleOwner: true,
        runtimeState,
      },
    },
    FINGERPRINT,
  );
}

test("the engine is still to come until it is ready or has failed", () => {
  expect(isOpening({ status: "idle" }, null)).toBe(true);
  expect(isOpening(OPENING, { generation: 1, status: "opening_engine" })).toBe(
    true,
  );
  expect(isOpening(READY, { generation: 1, status: "bootstrapping" })).toBe(
    true,
  );
  expect(isOpening(READY, { generation: 1, status: "ready" })).toBe(false);

  // A read that waited for a failed engine would never report anything.
  expect(isOpening(FAILED, { generation: 1, status: "opening_engine" })).toBe(
    false,
  );
  expect(
    isOpening(READY, { error: "no root", generation: 1, status: "error" }),
  ).toBe(false);
});
