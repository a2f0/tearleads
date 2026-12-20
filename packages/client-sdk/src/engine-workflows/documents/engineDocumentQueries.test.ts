import { expect, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../engine";
import type { ContainerDocumentQueries } from "../../workflows/container-contents/documentQueries/types";
import { createEngineDocumentQueries } from "./engineDocumentQueries";

type Intent = Extract<
  EngineClientCommandResult,
  { readonly kind: "localIntents" }
>["intents"][number];

function folderMove(
  folderId: string,
  syncStatus: Intent["syncStatus"],
): Intent {
  const time = "2026-01-01T00:00:00.000Z";
  return {
    createdAt: time,
    failureCode: null,
    holdKind: null,
    holdSince: null,
    id: `move-${folderId}`,
    intentType: "container.move",
    lane: "container.move",
    lastError: null,
    localId: null,
    sourceContainerId: "root",
    subjectId: folderId,
    syncStatus,
    targetContainerId: "target",
    updatedAt: time,
  };
}

test("lists every unsettled folder move once, also one refused meanwhile", async () => {
  // The move of "both" is refused between two questions. The engine parks a
  // move as denied after a 403, and as unavailable without its destination.
  const listed: Record<string, Intent[]> = {
    blocked: [folderMove("both", "blocked"), folderMove("refused", "blocked")],
    denied: [folderMove("forbidden", "denied")],
    pending: [folderMove("waiting", "pending"), folderMove("both", "pending")],
    synced: [folderMove("settled", "synced")],
    unavailable: [folderMove("astray", "unavailable")],
  };
  const dispatch = async (
    command: EngineClientCommand,
  ): Promise<EngineClientCommandResult> => {
    if (command.method !== "listLocalIntents") {
      throw new Error(`Unexpected command ${command.method}`);
    }
    expect(command.lane).toBe("container.move");
    return {
      intents: listed[command.status ?? ""] ?? [],
      kind: "localIntents",
    };
  };
  const client = { dispatch } as Partial<EngineClient> as EngineClient;
  const queries = createEngineDocumentQueries(
    client,
    {} as ContainerDocumentQueries,
  );

  expect(
    await queries.listRecoveryFolderMoveIds({ currentOrganizationId: null }),
  ).toEqual(["waiting", "both", "refused", "forbidden", "astray"]);
});
