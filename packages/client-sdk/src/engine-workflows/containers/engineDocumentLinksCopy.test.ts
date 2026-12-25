import { expect, test } from "bun:test";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type { EngineClient, EngineClientCommand } from "../../engine";
import { createEngineDocumentLinks } from "./engineDocumentLinks";

/** What the engine is asked for when `userId` saves a copy, or nobody signed in. */
async function requestOf(userId: string | null): Promise<EngineClientCommand> {
  const commands: EngineClientCommand[] = [];
  const client = {
    async dispatch(command: EngineClientCommand) {
      commands.push(command);
      return { kind: "unexpected" };
    },
  } as unknown as EngineClient;
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "http://localhost:3001",
  });
  try {
    if (userId) {
      tearleads.session.setContext({
        authToken: "token",
        containerId: "root",
        defaultOrganizationId: "organization",
        isAuthenticated: true,
        isRoot: false,
        organizationId: "organization",
        userId,
      });
    }
    const links = createEngineDocumentLinks(client, tearleads);
    const copied = await links.copyDocumentToContainer({
      sourceLocalId: "note",
      targetContainerId: "folder",
    });
    expect(copied).toBeNull();
  } finally {
    tearleads.dispose();
  }
  const [command, ...others] = commands;
  if (!command || others.length > 0) throw new Error("one call was expected");
  return command;
}

test("a copy belongs to the user who makes it", async () => {
  expect(await requestOf("alice")).toEqual({
    method: "copyDocument",
    params: { containerId: "folder", sourceLocalId: "note", userId: "alice" },
  });
  expect(await requestOf(null)).toEqual({
    method: "copyDocument",
    params: { containerId: "folder", sourceLocalId: "note" },
  });
});
