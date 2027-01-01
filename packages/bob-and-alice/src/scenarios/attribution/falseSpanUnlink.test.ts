import { expect, test } from "bun:test";
import { readText } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { useScenarioWorld } from "../scenarioSetup.testUtils";
import {
  setupVoidedSpanUnlinkFixture,
  voidReports,
} from "./falseSpan.testUtils";

keepPersistentDeviceBacking(
  "restarts an offline writer, forges queued spans, and inspects voided errors via SQL",
);

const scenario = useScenarioWorld();

// A writer signs an update whose declared span claims operations its payload
// does not carry. A reader voids the update and still unlinks the document
// (rotating the content key via the sealed DEK keyring). A fresh install
// replays across both epochs, voids the forged update once, and reads all
// honest edits.
test("a reader unlinks a document past a false-span update it voided", async () => {
  const world = await scenario.create();
  const { bob, document, handoff, liar, reader } =
    await setupVoidedSpanUnlinkFixture(world, {
      assertForgedCount: (count) => expect(count).toBe(1),
      forgedText: "seed\nalice\n",
      initialText: "seed\n",
    });

  expect(await readText(reader, world.documentRef(document))).toBe("seed\n");
  expect(voidReports(reader)).toBe(1);
  await world.unlinkDocument(bob, document, handoff);
  // Unlinking via the sealed DEK keyring never re-reads history; the void is
  // reported once.
  expect(voidReports(reader)).toBe(1);

  await world.editDocument(bob, document, "seed\nbob\n", reader);
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, world.documentRef(document))).toBe(
    "seed\nbob\n",
  );
  expect(voidReports(fresh)).toBe(1);
  expect(await readText(liar, world.documentRef(document))).toContain("bob");
  expectNoSecurityIncidents(world);
}, 240_000);
