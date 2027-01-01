import { expect, test } from "bun:test";
import { readText } from "../harness/documentReads";
import { keepPersistentDeviceBacking } from "../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  setupVoidedSpanUnlinkFixture,
  voidReports,
} from "./attribution/falseSpan.testUtils";
import { useScenarioWorld } from "./scenarioSetup.testUtils";

keepPersistentDeviceBacking(
  "restarts an offline writer, forges queued spans, and inspects voided errors via SQL",
);

const scenario = useScenarioWorld();

// Every committed update of the document declares an operation its payload
// does not carry, so a reader voids all of them and holds an empty document.
// Unlinking still rotates the content key cleanly via the sealed DEK keyring,
// and fresh installs across one or more rotations void the forged update once
// and read every honest edit.
test("a reader unlinks a document whose every update it voided", async () => {
  const world = await scenario.create();
  const { bob, document, handoff, liar, reader } =
    await setupVoidedSpanUnlinkFixture(world, {
      assertForgedCount: (count) => expect(count).toBeGreaterThan(0),
      forgedText: "alice\n",
      initialText: "",
    });

  expect(await readText(reader, world.documentRef(document))).toBe("");
  expect(voidReports(reader)).toBeGreaterThan(0);
  const reported = voidReports(reader);
  await world.unlinkDocument(bob, document, handoff);
  // Unlinking via the sealed DEK keyring never re-reads history; each void is
  // reported once.
  expect(voidReports(reader)).toBe(reported);

  await world.editDocument(bob, document, "bob\n", reader);
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe("bob\n");
  expect(voidReports(fresh)).toBe(reported);
  expect(await readText(liar, world.documentRef(document))).toContain("bob");

  // A second rotation is accepted, and a device installed after it replays
  // across all epochs via the sealed DEK keyring.
  await world.linkDocument(bob, document, handoff);
  await world.unlinkDocument(bob, document, handoff);
  expect(voidReports(reader)).toBe(reported);
  expect(await readText(fresh, world.documentRef(document))).toBe("bob\n");
  const later = await world.newDevice(bob);
  expect(await readText(later, world.documentRef(document))).toBe("bob\n");
  expect(voidReports(later)).toBe(reported);
  expectNoSecurityIncidents(world);
}, 240_000);
