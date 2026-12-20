import { expect, test } from "bun:test";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { listEngineLocalOrganizations } from "./engineLocalOrganizations";

const ORGANIZATION_ID = "org-alice";
const SLOT = await deriveOrganizationMetadataContainerSystemSlot({
  organizationId: ORGANIZATION_ID,
});

/** An engine with the user's root and the folder of group names, with one named document in the latter. */
function engineWithNamesFolder(claimedSystemSlot?: string): EngineClient {
  const root = {
    id: "root",
    localCreatedAt: "2026-04-07T00:00:00.000Z",
    organizationId: ORGANIZATION_ID,
    parentId: null,
    systemSlot: null,
  };
  const names = {
    ...root,
    ...(claimedSystemSlot === undefined ? {} : { claimedSystemSlot }),
    id: "names",
    systemSlot: SLOT,
  };
  const answers: Readonly<Record<string, unknown>> = {
    listAllDocuments: { kind: "allDocuments", result: { documents: [] } },
    listContainers: { containers: [names, root], kind: "containers" },
    listDocuments: { documents: [{ localId: "profile" }], kind: "documents" },
    listLocalOrganizations: { kind: "localOrganizations", organizations: [] },
  };
  const client = {
    dispatch: async (command: EngineClientCommand) => {
      if (command.method !== "readDocument") return answers[command.method];
      return command.localId === "profile"
        ? {
            document: { fields: { name: "Acme" } },
            kind: "documentRead",
          }
        : { kind: "none" };
    },
  };
  return client as unknown as EngineClient;
}

test("only a folder with a proven role gives the organization's name", async () => {
  expect(await listEngineLocalOrganizations(engineWithNamesFolder())).toEqual([
    { name: "Acme", organizationId: ORGANIZATION_ID, rootContainerId: "root" },
  ]);
  expect(
    await listEngineLocalOrganizations(engineWithNamesFolder(SLOT)),
  ).toEqual([
    { name: null, organizationId: ORGANIZATION_ID, rootContainerId: "root" },
  ]);
});
