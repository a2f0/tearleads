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

test("lists refused folder moves too, and none twice when one is refused meanwhile", async () => {
  // The engine refuses the move of "both" between the two questions.
  const listed: Record<string, Intent[]> = {
    blocked: [folderMove("both", "blocked"), folderMove("refused", "blocked")],
    pending: [folderMove("waiting", "pending"), folderMove("both", "pending")],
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
  ).toEqual(["waiting", "both", "refused"]);
});
