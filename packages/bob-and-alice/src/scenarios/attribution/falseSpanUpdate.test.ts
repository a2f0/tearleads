import { expect, test } from "bun:test";
import { readText } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  openSharedDocumentForBob,
  useScenarioWorld,
} from "../scenarioSetup.testUtils";
import {
  queueAndSendForgedDocumentEdit,
  voidReports,
} from "./falseSpan.testUtils";

keepPersistentDeviceBacking(
  "restarts an offline writer, forges queued spans, and inspects voided errors via SQL",
);

const scenario = useScenarioWorld();

// A writer signs an update whose declared span claims operations its payload
// does not carry. The API cannot read the payload and stores it; every
// reader voids it and keeps syncing, so the other writer's edits still land
// everywhere and its own sync never wedges.
test("a reader voids a false-span update and keeps syncing", async () => {
  const world = await scenario.create();
  const {
    alice,
    aliceDevice: offline,
    bob,
    bobDevice: reader,
    document,
  } = await openSharedDocumentForBob(world, "seed\n");
  expect(await readText(reader, world.documentRef(document))).toBe("seed\n");

  // Alice's edit queues offline; a modified client then forges its span and
  // signs that on the next start.
  const { liar } = await queueAndSendForgedDocumentEdit(
    world,
    alice,
    offline,
    document,
    "seed\nalice\n",
    { assertForgedCount: (count) => expect(count).toBe(1) },
  );

  // Bob voids it once and his own edits still settle and reach Alice.
  await world.editDocument(bob, document, "seed\nbob\n", reader);
  expect(voidReports(reader)).toBe(1);
  for (let pass = 0; pass < 3; pass += 1) {
    expect(await readText(reader, world.documentRef(document))).toBe(
      "seed\nbob\n",
    );
  }
  expect(voidReports(reader)).toBe(1);
  const aliceText = await readText(liar, world.documentRef(document));
  expect(aliceText).toContain("bob");

  // A fresh install of Bob judges the same served history the same way.
  const freshReader = await world.newDevice(bob);
  expect(await readText(freshReader, world.documentRef(document))).toBe(
    "seed\nbob\n",
  );
  expect(voidReports(freshReader)).toBe(1);
  expectNoSecurityIncidents(world);
}, 180_000);
