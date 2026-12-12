import { expect, test } from "bun:test";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import {
  awaitsRootSystemFolderNames,
  findLegacyPersonalContactsNode,
} from "./contactsSlotVersions";

const CURRENT = "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const EARLIER = "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ORG = "0d2c8e04-5a0e-4c62-9a0b-0f3d9f3a6c11";

function child(systemSlot: string | null, metadataReady: boolean) {
  return {
    id: `node-${systemSlot}`,
    metadataReady,
    name: metadataReady ? "Contacts" : "",
    organizationId: ORG,
    parentId: "root-1",
    systemSlot,
  };
}

const paired = { systemSlot: CURRENT };
const seedBacked = { legacySystemSlots: [EARLIER], systemSlot: CURRENT };
const awaits = (
  nodes: ReadonlyArray<ReturnType<typeof child>>,
  contacts: typeof paired | typeof seedBacked = paired,
) => awaitsRootSystemFolderNames(nodes, contacts, ORG, "root-1");

test("a paired install waits for the name of a listed system folder it cannot derive", () => {
  expect(awaits([child(EARLIER, false)])).toBe(true);
  // Once named, the by-name lookup decides, so nothing is pending.
  expect(awaits([child(EARLIER, true)])).toBe(false);
  expect(
    findLegacyPersonalContactsNode(
      [child(EARLIER, true)],
      CURRENT,
      ORG,
      "root-1",
    )?.id,
  ).toBe(`node-${EARLIER}`);
});

test("folders an install can tell apart without a name do not hold it", () => {
  // Its own slot, an ordinary folder, and the organization's reserved slots.
  expect(awaits([child(CURRENT, false)])).toBe(false);
  expect(awaits([child(null, false)])).toBe(false);
  expect(awaits([child(deriveOrganizationTrashSystemSlot(ORG), false)])).toBe(
    false,
  );
  // An install that derives the earlier slot finds that folder by its slot.
  expect(awaits([child(EARLIER, false)], seedBacked)).toBe(false);
  // Another organization's system folder, reached through a share.
  expect(
    awaits([
      {
        ...child(EARLIER, false),
        organizationId: "another-organization",
        parentId: "their-root",
      },
    ]),
  ).toBe(false);
});

test("an unnamed folder under the account's root holds a paired install whose own root id is stale", () => {
  // After a cold sign-in the install can still hold its pre-sign-in root id
  // while the listing is of the account's root.
  const underAccountRoot = {
    ...child(EARLIER, false),
    parentId: "server-root",
  };
  expect(
    awaitsRootSystemFolderNames([underAccountRoot], paired, ORG, "local-root"),
  ).toBe(true);
  expect(
    awaitsRootSystemFolderNames([underAccountRoot], paired, ORG, null),
  ).toBe(true);
});
