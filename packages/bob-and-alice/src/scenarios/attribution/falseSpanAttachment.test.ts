import { expect, test } from "bun:test";
import { readDocument } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import { until } from "../../harness/until";
import {
  openSharedDocumentForBob,
  useScenarioWorld,
} from "../scenarioSetup.testUtils";
import { queueAndSendForgedDocumentEdit } from "./falseSpan.testUtils";

keepPersistentDeviceBacking(
  "restarts an offline writer and forges queued update spans via SQL",
);

const scenario = useScenarioWorld();

// A writer signs an update whose declared span claims operations its payload
// does not carry. No version can hold them, so before the processed cursor
// the API refused every later attachment bind and detach on the document. A
// reader that voided the update attaches a file, the bind lands, and removing
// it detaches the binding.
test("a reader binds and detaches an attachment past a false-span update it voided", async () => {
  const world = await scenario.create();
  const {
    alice,
    aliceDevice: offline,
    bobDevice: reader,
    document,
  } = await openSharedDocumentForBob(world, "seed\n");

  await queueAndSendForgedDocumentEdit(
    world,
    alice,
    offline,
    document,
    "seed\nalice\n",
    { assertForgedCount: (count) => expect(count).toBe(1) },
  );

  // Bob voids the update as he reads the document, then attaches a file.
  const store = await readDocument(reader, world.documentRef(document));
  if (!store) throw reader.failure("cannot open the document");
  await reader.idle();
  store.attachFiles([
    {
      bytes: new TextEncoder().encode("attached past the liar"),
      mimeType: "text/plain",
      name: "note.txt",
    },
  ]);
  await until(
    () => store.getSnapshot().attachments.length === 1,
    "the attachment slot",
  );
  const [slot] = store.getSnapshot().attachments;
  if (!slot) throw reader.failure("no attachment slot");
  const documentId = world.documentRef(document).documentId;
  const bound = async () => {
    const listed = await reader.sdk.documents
      .workflowRuntime()
      .apiClient.listDocumentAttachments(documentId, { refresh: true });
    return (listed?.attachments ?? []).some(
      ({ slotId }) => slotId === slot.slotId,
    );
  };
  await until(bound, "the attachment binding");
  await reader.idle();
  expect(store.getSnapshot().attachmentStatusBySlotId[slot.slotId]).toBe(
    undefined,
  );

  store.removeAttachment(slot.slotId);
  await until(async () => !(await bound()), "the attachment detach");
  await reader.idle();
  expect(store.getSnapshot().attachments).toEqual([]);
  expectNoSecurityIncidents(world);
}, 180_000);
