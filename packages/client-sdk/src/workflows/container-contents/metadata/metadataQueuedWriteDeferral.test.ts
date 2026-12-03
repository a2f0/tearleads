import { expect, test } from "bun:test";
import { createContainerMetadataDocument } from "./containerMetadataDocument";
import {
  createContainerRecord,
  createDocumentRecord,
} from "./metadata.testFixtures";
import {
  isMetadataPullOwed,
  metadataPullBeforeHeal,
  resetMetadataQueuedWriteDeferral,
  shouldDeferMetadataQueuedWrites,
} from "./metadataQueuedWriteDeferral";
import {
  createDetachedContainerMetadataState,
  installDetachedContainerMetadataState,
} from "./metadataStateIsolation";
import type { ContainerMetadataState } from "./metadataTypes";

async function createMetadataState(
  id: string,
): Promise<ContainerMetadataState> {
  const container = createContainerRecord({ id, parentId: null });
  return {
    container,
    doc: await createContainerMetadataDocument(container.id),
    record: createDocumentRecord({ documentId: `${id}-document`, id }),
  };
}

test("the first refused heal asks for a pull-only pass, and the next does not", async () => {
  const metadataState = await createMetadataState("heal-catch-up-metadata");
  let requested = 0;
  const pullBeforeHeal = metadataPullBeforeHeal({
    isCurrent: () => true,
    metadataState,
    onDurableStateNeedsReload: () => {
      requested += 1;
    },
  });

  expect(pullBeforeHeal?.()).toBe(true);
  expect(requested).toBe(1);
  expect(shouldDeferMetadataQueuedWrites(metadataState)).toBe(true);
  expect(isMetadataPullOwed(metadataState)).toBe(true);

  // Refused again with the pull still owed: terminal, nothing more is asked.
  expect(pullBeforeHeal?.()).toBe(false);
  expect(requested).toBe(1);

  resetMetadataQueuedWriteDeferral(metadataState);
  expect(shouldDeferMetadataQueuedWrites(metadataState)).toBe(false);
});

test("a superseded pass records nothing", async () => {
  const metadataState = await createMetadataState("heal-catch-up-superseded");
  let requested = 0;
  const pullBeforeHeal = metadataPullBeforeHeal({
    isCurrent: () => false,
    metadataState,
    onDurableStateNeedsReload: () => {
      requested += 1;
    },
  });

  expect(pullBeforeHeal?.()).toBe(false);
  expect(requested).toBe(0);
  expect(isMetadataPullOwed(metadataState)).toBe(false);
});

test("a caller that cannot request a pass offers no answer", async () => {
  const metadataState = await createMetadataState("heal-catch-up-no-request");

  expect(
    metadataPullBeforeHeal({ isCurrent: () => true, metadataState }),
  ).toBeUndefined();
});

// Deferral state is keyed on the live state, which a detached pass never
// resets: installing a record of another identity starts it over.
test("installing another document identity starts the deferral over", async () => {
  const live = await createMetadataState("heal-catch-up-identity");
  const refuse = metadataPullBeforeHeal({
    isCurrent: () => true,
    metadataState: live,
    onDurableStateNeedsReload: () => undefined,
  });
  expect(refuse?.()).toBe(true);

  const sameIdentity = await createDetachedContainerMetadataState(live);
  installDetachedContainerMetadataState(live, sameIdentity);
  expect(isMetadataPullOwed(live)).toBe(true);

  const otherIdentity = await createDetachedContainerMetadataState(live);
  otherIdentity.record = {
    ...otherIdentity.record,
    documentId: "heal-catch-up-identity-replacement",
  };
  installDetachedContainerMetadataState(live, otherIdentity);
  expect(isMetadataPullOwed(live)).toBe(false);
});
