import { afterEach, expect, test } from "bun:test";
import { lapseOrganizationBillingForTest } from "@tearleads/api/test-runtime";
import { readDocument } from "../../harness/documentReads";
import {
  expectAccess,
  expectNoSecurityIncidents,
} from "../../harness/expectations";
import { documentWrite } from "../../harness/transport";
import { until } from "../../harness/until";
import { World } from "../../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Sync runs in the engine, so only the engine sees the API refuse a write for
// payment. The app asks the gate which organization to show a prompt for.
test("a write refused for payment names its organization, and goes out once it is paid", async () => {
  const current = await World.create({ fastLaneBackoff: true });
  world = current;
  const alice = await current.register("alice");
  const [laptop] = alice.devices;
  if (!laptop) throw new Error("Expected Alice's device");
  const note = await current.createDocument(
    alice,
    current.root(alice),
    "before",
  );
  await laptop.idle();
  const store = await readDocument(laptop, current.documentRef(note));
  if (!store) throw laptop.failure("cannot open its own note");
  const { organizationId, sdk, transport } = laptop;
  const gate = sdk.syncBillingGate;
  expect(gate.isBlocked).toBe(false);

  const restore = await lapseOrganizationBillingForTest(organizationId);
  const from = transport.history.length;
  const isWrite = documentWrite(note.documentId);
  const answers = () =>
    transport.history
      .slice(from)
      .filter(isWrite)
      .map(({ status }) => status);
  await store.setText("after");
  await until(() => gate.isBlocked, "the gate to hear of the refusal", 30_000);
  expect(answers()).toContain(402);
  expect(gate.isBlockedForOrganization(organizationId)).toBe(true);
  expect(gate.listBlocksOutsideOrganization("another")).toEqual([
    organizationId,
  ]);

  await restore();
  await until(() => answers().includes(200), "the write to go out", 90_000);
  current.model.edit(note.documentId, alice.userId, "after");
  await current.newDevice(alice);
  await expectAccess(current, note);
  expectNoSecurityIncidents(current);
}, 180_000);
